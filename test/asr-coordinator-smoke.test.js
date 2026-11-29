'use strict';
const assert = require('assert/strict');
const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { pcm, wav, cleanupSmoke, withSmokeRoot, removeSmokeRoot, assertReportSeparate } = require('../scripts/asr-coordinator-smoke-lifecycle');
const validName = 'relay-asr-12345678-1234-4123-8123-123456789abc';
const goodSamples = Buffer.from([0, 0, 1, 0]);
assert.deepEqual(pcm(wav(goodSamples)), goodSamples);
assert.throws(() => pcm(wav(Buffer.alloc(0))), /Nonempty complete PCM16/);
assert.throws(() => pcm(wav(Buffer.alloc(1))), /Nonempty complete PCM16/);
assert.throws(() => pcm(wav(goodSamples).subarray(0, 45)), /Truncated WAV chunk/);
const noFormat = wav(goodSamples); noFormat.write('JUNK', 12);
assert.throws(() => pcm(noFormat), /format must precede/);

async function fixture(fault) {
  const steps = [], report = { success: false }; let saved, deleted = false;
  const step = name => async () => { steps.push(name); if (fault === name) throw new Error('injected'); };
  const options = { report, checksPassed: true, names: [validName],
    closeServer: step('server'), closeRoutes: step('routes'), stopChildren: step('stop'), waitChildren: step('children'),
    removeContainer: async name => { assert.equal(name, validName); steps.push('remove'); if (fault === 'remove') throw new Error('already absent'); },
    containerAbsent: async name => { assert.equal(name, validName); steps.push('inventory'); return fault !== 'inventory'; },
    closeUploads: step('uploads'), removeRoot: async () => { steps.push('root'); deleted = true; },
    persist: async value => { steps.push('persist'); saved = structuredClone(value); } };
  let error;
  try { await cleanupSmoke(options); } catch (caught) { error = caught; }
  return { steps, report, saved, deleted, error };
}
(async () => {
  const pathsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'asr-coordinator-smoke-'));
  try {
    const source = path.join(pathsRoot, 'fixture.wav'), hardlink = path.join(pathsRoot, 'alias.wav');
    const original = wav(goodSamples); await fs.writeFile(source, original); await fs.link(source, hardlink);
    await assert.rejects(assertReportSeparate(source, source), /must not overwrite/);
    await assert.rejects(assertReportSeparate(source, hardlink), /file identity/);
    const symlink = path.join(pathsRoot, 'symlink.wav');
    try {
      await fs.symlink(source, symlink, 'file');
      await assert.rejects(assertReportSeparate(source, symlink), /resolves to fixture/);
    } catch (error) {
      if (error.code !== 'EPERM') throw error;
      // Windows may deny symlink creation without Developer Mode. Exercise its
      // resolved metadata contract without relaxing the collision assertion.
      await assert.rejects(assertReportSeparate(source, symlink, {
        realpath: async filename => filename === symlink ? source : fs.realpath(filename),
        stat: async (filename, options) => fs.stat(filename === symlink ? source : filename, options),
      }), /resolves to fixture/);
    }
    await assertReportSeparate(source, path.join(pathsRoot, 'new-report.json'));
    const different = path.join(pathsRoot, 'old-report.json'); await fs.writeFile(different, '{}');
    await assertReportSeparate(source, different);
    for (const report of [source, hardlink]) {
      const child = spawnSync(process.execPath, [path.resolve(__dirname, '../scripts/asr-coordinator-smoke.js'),
        process.execPath, 'sha256:' + 'a'.repeat(64), source, report], { encoding: 'utf8', timeout: 10000 });
      assert.equal(child.status, 1); assert.match(child.stderr, /fixture/);
      assert.deepEqual(await fs.readFile(source), original, 'CLI rejects collision before overwriting fixture');
    }
  } finally { await removeSmokeRoot(pathsRoot); }
  for (const phase of ['state_setup', 'module_import', 'listen']) {
    let capturedRoot, saved; const persisted = [];
    await assert.rejects(withSmokeRoot({ report: { success: true },
      persist: async value => { saved = structuredClone(value); persisted.push(saved.success); },
      operation: async context => {
        capturedRoot = context.root;
        await fs.writeFile(path.join(capturedRoot, 'setup-marker'), phase);
        throw new Error(`injected ${phase}`);
      },
    }), new RegExp(phase));
    await assert.rejects(fs.lstat(capturedRoot), { code: 'ENOENT' });
    assert.equal(saved.success, false); assert.equal(saved.temporary_root_removed, true);
    assert.equal(saved.execution_failure, 'Error'); assert.ok(persisted.every(value => value === false), 'Early failures overwrite stale success evidence');
  }
  let retainedRoot, retainedReport;
  await assert.rejects(withSmokeRoot({ report: {}, persist: async value => { retainedReport = structuredClone(value); },
    operation: async context => { retainedRoot = context.root; context.cleanupManaged = true; await fs.writeFile(path.join(retainedRoot, '.owner-lock'), 'retained'); throw new Error('runtime failure'); },
  }), /runtime failure/);
  assert.equal(await fs.readFile(path.join(retainedRoot, '.owner-lock'), 'utf8'), 'retained');
  assert.equal(retainedReport.success, false); assert.equal(retainedReport.temporary_root_removed, false);
  await removeSmokeRoot(retainedRoot); // Test owns this fixture; no worker exists.

  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'asr-smoke-user-fixture-'));
  try {
    const nested = path.join(outside, 'asr-coordinator-smoke-unowned'); await fs.mkdir(nested);
    await fs.writeFile(path.join(nested, 'user-marker'), 'preserved'); let ran = false, saved;
    await assert.rejects(withSmokeRoot({ report: {}, makeRoot: async () => nested,
      persist: async value => { saved = structuredClone(value); }, operation: async () => { ran = true; },
    }), /directly inside temporary/);
    assert.equal(ran, false); assert.equal(await fs.readFile(path.join(nested, 'user-marker'), 'utf8'), 'preserved');
    assert.equal(saved.success, false); assert.equal(saved.temporary_root_removed, false);
  } finally {
    assert.equal(path.dirname(path.resolve(outside)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(outside).startsWith('asr-smoke-user-fixture-'));
    await fs.rm(outside, { recursive: true, force: true });
  }
  const success = await fixture(); assert.equal(success.saved.success, true); assert.equal(success.deleted, true);
  assert.equal(success.steps.at(-1), 'persist');
  const routeFailure = await fixture('routes');
  assert.match(routeFailure.error.message, /routes_close/);
  assert.deepEqual(routeFailure.steps, ['server', 'routes', 'stop', 'children', 'remove', 'inventory', 'children', 'uploads', 'persist']);
  assert.equal(routeFailure.saved.success, false); assert.equal(routeFailure.saved.own_containers_removed, true);
  assert.equal(routeFailure.saved.all_docker_cli_children_exited, true); assert.equal(routeFailure.deleted, false, 'Store-close failure retains roots and existing locks');
  const uploadFailure = await fixture('uploads');
  assert.equal(uploadFailure.saved.success, false); assert.equal(uploadFailure.deleted, false); assert.equal(uploadFailure.steps.at(-1), 'persist');
  const removalRace = await fixture('remove');
  assert.equal(removalRace.saved.success, true, 'Exact absence is authoritative when sandbox already removed container');
  const remains = await fixture('inventory');
  assert.equal(remains.saved.own_containers_removed, false); assert.equal(remains.deleted, false);
  assert.equal(remains.steps.includes('uploads'), false, 'Unconfirmed termination preserves source pins');
  assert.equal(remains.steps.at(-1), 'persist');
  const childFailure = await fixture('children');
  assert.equal(childFailure.saved.all_docker_cli_children_exited, false); assert.equal(childFailure.deleted, false);
  assert.equal(childFailure.steps.includes('inventory'), true, 'Container cleanup still runs after child-wait failure');
  assert.equal(childFailure.steps.includes('uploads'), false);
  console.log('ASR coordinator smoke cleanup and WAV tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });

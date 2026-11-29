'use strict';
const assert = require('assert/strict');
const fs = require('fs/promises');
const path = require('path');
const os = require('os');

async function assertReportSeparate(fixturePath, reportPath, filesystem = fs) {
  const canonical = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  assert.notEqual(canonical(fixturePath), canonical(reportPath), 'Report must not overwrite fixture');
  const fixtureReal = await filesystem.realpath(fixturePath);
  const fixtureStat = await filesystem.stat(fixturePath, { bigint: true });
  let reportReal, reportStat;
  try {
    reportReal = await filesystem.realpath(reportPath);
    reportStat = await filesystem.stat(reportPath, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  assert.notEqual(canonical(fixtureReal), canonical(reportReal), 'Report resolves to fixture');
  assert.ok(fixtureStat.dev !== reportStat.dev || fixtureStat.ino !== reportStat.ino, 'Report aliases fixture file identity');
}

function assertSmokeRoot(root, temporaryDirectory = os.tmpdir()) {
  const resolved = path.resolve(root);
  assert.equal(path.dirname(resolved), path.resolve(temporaryDirectory), 'Smoke root must be directly inside temporary directory');
  assert.ok(path.basename(resolved).startsWith('asr-coordinator-smoke-'), 'Smoke root prefix required');
  return resolved;
}
async function removeSmokeRoot(root, temporaryDirectory = os.tmpdir()) {
  const resolved = assertSmokeRoot(root, temporaryDirectory);
  const stat = await fs.lstat(resolved);
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), 'Smoke root must be a real directory');
  await fs.rm(resolved, { recursive: true, force: true });
}
// Install the guard immediately after mkdtemp, before state/module/listen setup.
// Once runtime cleanup takes ownership, only its verified shutdown may delete.
async function withSmokeRoot({ report, persist, operation, temporaryDirectory = os.tmpdir(), makeRoot = prefix => fs.mkdtemp(prefix) }) {
  const root = await makeRoot(path.join(temporaryDirectory, 'asr-coordinator-smoke-'));
  const context = { root, report, cleanupManaged: false };
  try {
    assertSmokeRoot(root, temporaryDirectory);
    report.success = false;
    report.temporary_root_removed = false;
    await persist(report);
    return await operation(context);
  } catch (error) {
    report.success = false;
    report.execution_failure = error.code || error.name || 'execution_failed';
    throw error;
  } finally {
    if (!context.cleanupManaged) {
      try { await removeSmokeRoot(root, temporaryDirectory); report.temporary_root_removed = true; }
      catch { report.success = false; report.temporary_root_removed = false; report.cleanup_errors = [...(report.cleanup_errors || []), 'early_root_cleanup']; }
    }
    await persist(report);
  }
}

function pcm(data) {
  assert.ok(Buffer.isBuffer(data) && data.length >= 12, 'WAV header missing');
  assert.equal(data.toString('ascii', 0, 4), 'RIFF'); assert.equal(data.toString('ascii', 8, 12), 'WAVE');
  let formatSeen = false;
  for (let offset = 12; offset + 8 <= data.length;) {
    const type = data.toString('ascii', offset, offset + 4), size = data.readUInt32LE(offset + 4);
    assert.ok(offset + 8 + size <= data.length, 'Truncated WAV chunk');
    if (type === 'fmt ') {
      assert.ok(size >= 16, 'WAV format chunk too short');
      assert.equal(data.readUInt16LE(offset + 8), 1); assert.equal(data.readUInt16LE(offset + 10), 1);
      assert.equal(data.readUInt32LE(offset + 12), 16000); assert.equal(data.readUInt16LE(offset + 22), 16);
      formatSeen = true;
    }
    if (type === 'data') {
      assert.ok(formatSeen, 'PCM format must precede samples');
      assert.ok(size > 0 && size % 2 === 0, 'Nonempty complete PCM16 samples required');
      assert.ok(size <= 600 * 32000, 'PCM fixture exceeds ten minutes');
      return data.subarray(offset + 8, offset + 8 + size);
    }
    offset += 8 + size + size % 2;
  }
  throw new Error('PCM samples missing');
}
function wav(samples) {
  const header = Buffer.alloc(44); header.write('RIFF'); header.writeUInt32LE(36 + samples.length, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

// Independent cleanup phases preserve later cleanup even if a store close fails.
// Only this smoke's generated names may be removed. Never drop storage locks or
// upload pins while daemon-side worker termination remains unconfirmed.
async function cleanupSmoke({ report, checksPassed, names, closeServer, closeRoutes,
  stopChildren, waitChildren, removeContainer, containerAbsent, closeUploads, removeRoot, persist }) {
  const errors = [];
  async function attempt(phase, operation) {
    try { await operation(); return true; }
    catch { errors.push(phase); return false; }
  }
  const serverClosed = await attempt('server_close', closeServer);
  const routesClosed = await attempt('routes_close', closeRoutes);
  await attempt('children_stop', stopChildren);
  let childrenClosed = await attempt('children_close_before_remove', waitChildren);
  let absent = true;
  const inspectedNames = new Set(names);
  for (const name of inspectedNames) {
    if (!/^relay-asr-[0-9a-f-]{36}$/.test(name)) { errors.push('container_name_invalid'); absent = false; continue; }
    // rm can fail because the sandbox already removed its container. Exact-name
    // inventory is still mandatory and is the authoritative absence evidence.
    try { await removeContainer(name); } catch {}
    const confirmed = await attempt('container_absence', async () => {
      if (!await containerAbsent(name)) throw new Error('Container remains');
    });
    absent = absent && confirmed;
  }
  childrenClosed = await attempt('children_close_after_remove', waitChildren) && childrenClosed;
  if (names.some(name => !inspectedNames.has(name))) { absent = false; errors.push('late_container_creation'); }
  report.own_containers_created = new Set(names).size;
  report.own_containers_removed = absent;
  report.all_docker_cli_children_exited = childrenClosed;
  let uploadsClosed = false;
  if (absent && childrenClosed) uploadsClosed = await attempt('uploads_close', closeUploads);
  else errors.push('uploads_close_deferred_for_worker_recovery');
  report.temporary_root_removed = false;
  if (serverClosed && routesClosed && uploadsClosed && absent && childrenClosed && errors.length === 0) {
    report.temporary_root_removed = await attempt('root_remove', removeRoot);
  }
  report.cleanup_errors = errors;
  report.success = checksPassed && errors.length === 0 && report.temporary_root_removed;
  await persist(report);
  if (errors.length) throw new Error(`ASR smoke cleanup failed: ${errors.join(', ')}; retained storage requires supervised recovery`);
}
module.exports = { pcm, wav, cleanupSmoke, withSmokeRoot, removeSmokeRoot, assertReportSeparate };

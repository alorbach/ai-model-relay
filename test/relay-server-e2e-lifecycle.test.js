'use strict';
const assert = require('assert/strict');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const os = require('os');
const path = require('path');
const fs = require('fs');
const vm = require('vm');
const { minimalDockerEnvironment, createDockerHarness, cleanupAcceptance, listenLoopback } = require('../scripts/relay-server-e2e-lifecycle');
function child() {
  const result = new EventEmitter();
  result.pid = 123456; result.stdin = new PassThrough(); result.stdout = new PassThrough(); result.stderr = new PassThrough();
  result.kill = () => true; result.unref = () => { result.unrefCalled = true; };
  return result;
}
(async () => {
  const inherited = { SystemRoot: 'C:\\Windows', OPENAI_API_KEY: 'never-forward', DOCKER_HOST: 'remote', DOCKER_CONFIG: 'private', HTTPS_PROXY: 'secret' };
  assert.deepEqual(minimalDockerEnvironment('win32', inherited), { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', SystemRoot: 'C:\\Windows' });
  let captured;
  const environmentHarness = createDockerHarness({ dockerExecutable: '/docker', host: 'local', platform: 'win32', environment: inherited,
    spawnProcess: (exe, args, options) => { captured = options; const spawned = child(); queueMicrotask(() => spawned.emit('close', 0)); return spawned; } });
  environmentHarness.trackedSpawn('/docker', [], { env: inherited, shell: true });
  assert.deepEqual(captured.env, minimalDockerEnvironment('win32', inherited)); assert.equal(captured.shell, false);
  await environmentHarness.waitChildren(100);

  // kill() returning true is not termination evidence; a missing close must
  // reject in bounded time and prevent claiming all CLI children have exited.
  const hung = child(); let kills = 0;
  hung.kill = () => { kills++; return true; };
  const hungHarness = createDockerHarness({ dockerExecutable: '/docker', host: 'local', timeoutMs: 10, killWaitMs: 15, spawnProcess: () => hung });
  const began = Date.now();
  await assert.rejects(hungHarness.cli(['version']), /termination unconfirmed/);
  assert.ok(Date.now() - began < 1000); assert.equal(kills, 1); assert.equal(hung.unrefCalled, true);
  await assert.rejects(hungHarness.waitChildren(10), /closure unconfirmed/);

  // A timed-out CLI that really closes is still a failed operation, with
  // confirmed child exit. Do not return partial stdout as success.
  const killed = child(); killed.kill = () => { killed.emit('close', 0); return true; };
  const killedHarness = createDockerHarness({ dockerExecutable: '/docker', host: 'local', timeoutMs: 10, killWaitMs: 15, spawnProcess: () => killed });
  await assert.rejects(killedHarness.cli(['version']), /operation failed/); await killedHarness.waitChildren(100);

  const root = path.join(os.tmpdir(), 'relay-server-e2e-fault-test');
  const calls = []; let waited = false, removed = false;
  const report = {};
  const harness = { names: new Set(['first', 'second']),
    cli: async args => {
      const name = args[1] === 'rm' ? args.at(-1) : args[args.indexOf('--filter') + 1].includes('first') ? 'first' : 'second';
      calls.push([args[1], name]);
      if (name === 'first') throw new Error('Injected first-container daemon failure');
      if (args[1] === 'ls') return Buffer.from(calls.filter(([verb, who]) => verb === 'ls' && who === 'second').length === 1 ? 'id' : '');
      return Buffer.alloc(0);
    }, waitChildren: async () => { waited = true; } };
  const errors = await cleanupAcceptance({ server: { prepareShutdown: async () => {} }, harness, root, report, removeRoot: async () => { removed = true; } });
  assert.ok(errors.length >= 3); assert.ok(calls.some(([verb, name]) => verb === 'rm' && name === 'second'));
  assert.ok(calls.filter(([verb, name]) => verb === 'ls' && name === 'second').length === 2);
  assert.equal(waited, true); assert.equal(removed, false); assert.equal(report.own_containers_removed, false);
  assert.equal(report.all_docker_cli_children_exited, true); assert.equal(report.temporary_root_removed, false);
  assert.equal(report.temporary_root_retained_path, root);

  for (const fault of ['shutdown', 'children', 'none']) {
    let childWaited = false, rootRemoved = false;
    const outcome = {};
    await cleanupAcceptance({ server: { prepareShutdown: async () => { if (fault === 'shutdown') throw new Error('shutdown'); } },
      harness: { names: new Set(), cli: async () => Buffer.alloc(0), waitChildren: async () => { childWaited = true; if (fault === 'children') throw new Error('children'); } },
      root, report: outcome, removeRoot: async () => { rootRemoved = true; } });
    assert.equal(childWaited, true); assert.equal(rootRemoved, fault === 'none'); assert.equal(outcome.temporary_root_removed, fault === 'none');
  }
  // A shutdown promise that never settles must not skip the rest of cleanup.
  let drained = false;
  const pendingReport = {};
  await cleanupAcceptance({ server: { prepareShutdown: () => new Promise(() => {}) },
    harness: { names: new Set(), waitChildren: async () => { drained = true; } }, root, report: pendingReport, shutdownWaitMs: 10 });
  assert.equal(drained, true); assert.equal(pendingReport.server_shutdown_confirmed, false); assert.equal(pendingReport.temporary_root_removed, false);
  // Exercise the actual operator entrypoint: every bootstrap failure must reach
  // its outer finally. Filesystem mutations are intercepted; no fake path is
  // ever handed to the real filesystem for removal.
  const source = fs.readFileSync(path.join(__dirname, '../scripts/relay-server-e2e-smoke.js'), 'utf8');
  for (const fault of ['mkdtemp', 'mkdir', 'state-write', 'server-import', 'listen-error']) {
    let allocated = false, removedRoot, savedReport, serverImported = false, failedServerShutdown = false;
    const fakeServer = new EventEmitter();
    fakeServer.listen = () => { queueMicrotask(() => fakeServer.emit('error', new Error('Injected asynchronous bind failure'))); return fakeServer; };
    fakeServer.prepareShutdown = async () => { failedServerShutdown = true; };
    const fakeRoot = path.join(os.tmpdir(), 'relay-server-e2e-bootstrap-fault-test');
    const fakeProcess = { argv: ['node', 'smoke', path.resolve('docker.exe'), 'sha256:' + 'a'.repeat(64), 'sha256:' + 'b'.repeat(64), path.resolve('fixture.wav'), path.resolve('report.json')], env: {}, platform: process.platform };
    const entryRequire = moduleName => {
      if (moduleName === 'fs') return {
        mkdtempSync: () => { if (fault === 'mkdtemp') throw new Error('Injected mkdtemp failure'); allocated = true; return fakeRoot; },
        mkdirSync: () => { if (fault === 'mkdir') throw new Error('Injected mkdir failure'); },
        writeFileSync: () => { if (fault === 'state-write') throw new Error('Injected state-write failure'); },
        promises: { writeFile: async (target, contents) => { savedReport = JSON.parse(contents); } },
      };
      if (moduleName === './relay-server-e2e-lifecycle') return {
        createDockerHarness: () => ({ names: new Set(), waitChildren: async () => {}, trackedSpawn: () => { throw new Error('Unexpected spawn'); } }),
        cleanupAcceptance: options => cleanupAcceptance({ ...options, removeRoot: async target => { removedRoot = target; } }),
        listenLoopback,
      };
      if (moduleName === '../src/server') {
        serverImported = true;
        if (fault === 'listen-error') return { createServer: () => fakeServer };
        throw new Error('Injected server-import failure');
      }
      if (fault === 'listen-error' && moduleName === '../src/relay-settings') return { normalizeBlender: settings => settings };
      if (fault === 'listen-error' && moduleName === '../src/job-manager') return { JobManager: class {} };
      if (moduleName.startsWith('../src/')) throw new Error('Unexpected relay import');
      return require(moduleName);
    };
    await vm.runInNewContext(source, { require: entryRequire, process: fakeProcess, console: { log: () => {} }, Buffer, setTimeout, clearTimeout });
    assert.equal(fakeProcess.exitCode, 1); assert.equal(savedReport.success, false);
    assert.match(savedReport.failure, /Injected/); assert.equal(serverImported, ['server-import', 'listen-error'].includes(fault));
    assert.equal(savedReport.server_shutdown_confirmed, true); assert.equal(savedReport.all_docker_cli_children_exited, true);
    if (allocated) { assert.equal(removedRoot, fakeRoot); assert.equal(savedReport.temporary_root_removed, true); }
    else { assert.equal(removedRoot, undefined); assert.equal(savedReport.temporary_root_not_created, true); }
    if (fault === 'listen-error') {
      assert.equal(failedServerShutdown, true); assert.equal(fakeServer.listenerCount('error'), 0); assert.equal(fakeServer.listenerCount('listening'), 0);
    }
  }
  const listening = new EventEmitter();
  listening.listen = () => { queueMicrotask(() => listening.emit('listening')); return listening; };
  await listenLoopback(listening); assert.equal(listening.listenerCount('error'), 0); assert.equal(listening.listenerCount('listening'), 0);
  const throwing = new EventEmitter();
  throwing.listen = () => { throw new Error('synchronous bind failure'); };
  await assert.rejects(listenLoopback(throwing), /synchronous bind failure/); assert.equal(throwing.listenerCount('error'), 0); assert.equal(throwing.listenerCount('listening'), 0);
  let unsafeRemoved = false;
  const unsafeReport = {};
  await cleanupAcceptance({ harness: { names: new Set(), waitChildren: async () => {} }, root: os.tmpdir(), report: unsafeReport,
    removeRoot: async () => { unsafeRemoved = true; } });
  assert.equal(unsafeRemoved, false); assert.ok(unsafeReport.cleanup_errors.includes('Unsafe temporary root'));
  console.log('relay server E2E lifecycle: minimal env, bounded kill/close, best-effort cleanup, bootstrap faults and root containment passed');
})().catch(error => { console.error(error); process.exitCode = 1; });

'use strict';

const assert = require('assert');
const fs = require('fs').promises;
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { fork, spawn } = require('child_process');
const { EventEmitter, once } = require('events');
const { attachBridgeShutdown, stopBridgeChild } = require('../src/bridge-shutdown');
const { killProcessTree, waitForProcessResult } = require('../src/cuda-torch-venv');
const { JobManager } = require('../src/job-manager');
const { RenderUploadStore } = require('../src/render-upload-store');

const origin = 'https://shutdown.example';
const prefix = '/v1/relay/render/uploads';
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate) {
  for (let attempt = 0; attempt < 200; attempt++) { if (await predicate()) return; await delay(10); }
  throw new Error('Shutdown condition timed out');
}

async function childMain() {
  const { createServer } = require('../src/server');
  const root = process.argv[3];
  const server = createServer({
    security: { normalizeOrigin: value => value || '', isLocalAddress: () => true, getPairing: value => value === origin ? { token: 'paired' } : null, validateBridgeToken: (value, token) => value === origin && token === 'paired' },
    backends: {}, statusCache: {}, backgroundRefresh: false,
    renderUploads: { enabled: true, root, privateRootConfirmed: true },
  });
  if (process.argv.includes('--hang')) server.prepareShutdown = () => new Promise(() => {});
  attachBridgeShutdown(process, server);
  // A real active job owns a real descendant, which must not survive the Bridge.
  const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  worker.on('error', () => {});
  server.jobManager.run({ requestId: 'shutdown-active', type: 'chat', origin }, () => once(worker, 'exit').then(() => ({ success: true }))).catch(() => {});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  process.send({ type: 'fixture-ready', port: server.address().port, workerPid: worker.pid });
}

function post(port, route, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method: 'POST', path: route, agent: false, headers: { Origin: origin, 'X-Alorbach-Bridge-Token': 'paired', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => {
      const bytes = [];
      res.on('data', value => bytes.push(value));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(bytes).toString()) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
async function launch(root, hang = false) {
  const child = fork(__filename, ['--child', root, ...(hang ? ['--hang'] : [])], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
  let stderr = '';
  child.stderr.on('data', value => { stderr += value; });
  const ready = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Shutdown fixture startup timed out: ${stderr}`)), 10000);
    child.on('message', message => { if (message.type === 'fixture-ready') { clearTimeout(timeout); resolve(message); } });
    child.once('error', reject);
    child.once('exit', code => { clearTimeout(timeout); reject(new Error(`Shutdown fixture exited (${code}): ${stderr}`)); });
  });
  return { child, ...ready };
}
function alive(pid) { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } }

function simulatedWindowsTree() {
  const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null, connected: true });
  const taskkill = new EventEmitter();
  let taskkillInvocations = 0;
  let taskkillTimeout = false;
  let prepareRequest;
  child.send = message => { prepareRequest = message; };
  taskkill.kill = () => { taskkillTimeout = true; };
  return {
    child, taskkill,
    taskkillInvocations: () => taskkillInvocations,
    taskkillTimedOut: () => taskkillTimeout,
    killTree: (target, options) => killProcessTree(target, {
      ...options,
      platform: 'win32',
      spawnTaskkill(executable, args) {
        taskkillInvocations++;
        assert.match(executable, /\\System32\\taskkill\.exe$/i);
        assert.deepStrictEqual(args, ['/pid', String(child.pid), '/T', '/F']);
        return taskkill;
      },
    }),
    acknowledge: () => child.emit('message', { type: 'shutdown-ready', requestId: prepareRequest.requestId }),
    exitRoot() {
      child.exitCode = 1;
      child.emit('exit', 1);
      child.emit('close', 1);
    },
  };
}

async function testWindowsShutdown() {
  const delayed = simulatedWindowsTree();
  let stopped = false;
  const stopping = stopBridgeChild(delayed.child, { platform: 'win32', killTree: delayed.killTree });
  stopping.then(() => { stopped = true; });
  delayed.acknowledge();
  delayed.exitRoot();
  await new Promise(setImmediate);
  assert.equal(stopped, false);
  delayed.taskkill.emit('exit', 0);
  assert.deepStrictEqual(await stopping, { prepared: true });

  const failed = simulatedWindowsTree();
  const failing = stopBridgeChild(failed.child, { platform: 'win32', killTree: failed.killTree });
  failed.acknowledge();
  failed.exitRoot();
  failed.taskkill.emit('exit', 1);
  await assert.rejects(failing, /process-tree shutdown could not be confirmed/);

  const beforePreparation = simulatedWindowsTree();
  const exiting = stopBridgeChild(beforePreparation.child, { platform: 'win32', killTree: beforePreparation.killTree });
  beforePreparation.exitRoot();
  await assert.rejects(exiting, /process-tree shutdown could not be confirmed/);
  assert.equal(beforePreparation.taskkillInvocations(), 0);

  const stuckTaskkill = simulatedWindowsTree();
  const timingOut = stuckTaskkill.killTree(stuckTaskkill.child, { timeoutMs: 20 });
  stuckTaskkill.exitRoot();
  assert.equal(await timingOut, false);
  await waitFor(stuckTaskkill.taskkillTimedOut);

  const stuckRoot = simulatedWindowsTree();
  const awaitingRoot = stuckRoot.killTree(stuckRoot.child, { timeoutMs: 20 });
  stuckRoot.taskkill.emit('exit', 0);
  assert.equal(await awaitingRoot, false);

  const failedSpawn = simulatedWindowsTree();
  const awaitingTaskkill = failedSpawn.killTree(failedSpawn.child, { timeoutMs: 20 });
  failedSpawn.taskkill.emit('error', new Error('taskkill could not be started'));
  assert.equal(await awaitingTaskkill, false);
}

async function testWindowsGpuSlot() {
  for (const [stopReason, exitCode] of [['cancelled', 0], ['cancelled', 1], ['timeout', 1]]) {
    const simulated = simulatedWindowsTree();
    const manager = new JobManager({ maxConcurrent: 2 });
    const first = manager.run({ requestId: 'stopping', type: 'upscale', provider: 'local-upscale' }, async session => {
      const result = await waitForProcessResult(simulated.child, {
        signal: session.signal,
        timeoutMs: stopReason === 'timeout' ? 20 : 1000,
        platform: 'win32',
        killTree: simulated.killTree,
      });
      assert.equal(result.stopReason, stopReason);
      return { success: false, category: result.stopReason, termination_confirmed: result.termination_confirmed };
    });
    let secondStarted = false;
    const second = manager.run({ requestId: 'queued', type: 'upscale', provider: 'local-upscale' }, () => {
      secondStarted = true;
      return { success: true };
    });
    await new Promise(setImmediate);
    if (stopReason === 'cancelled') manager.cancelByRequestId('stopping');
    await waitFor(() => simulated.taskkillInvocations() === 1);
    simulated.exitRoot();
    if (stopReason === 'timeout') manager.cancelByRequestId('stopping');
    await new Promise(setImmediate);
    assert.equal(secondStarted, false);
    assert.equal(simulated.taskkillInvocations(), 1);
    simulated.taskkill.emit('exit', exitCode);
    const firstResult = await first;
    assert.equal(firstResult.termination_confirmed, exitCode === 0);
    if (exitCode === 0) {
      assert.equal((await second).success, true);
    } else {
      assert.equal(firstResult.quarantined, true);
      assert.equal(secondStarted, false);
      manager.cancelByRequestId('queued');
      await second;
    }
  }
}

async function parentMain() {
  await testWindowsShutdown();
  await testWindowsGpuSlot();
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-shutdown-'));
  const children = [];
  const workerPids = [];
  try {
    const root = path.join(temporary, 'normal');
    const fixture = await launch(root);
    children.push(fixture.child);
    workerPids.push(fixture.workerPid);
    const created = await post(fixture.port, prefix, JSON.stringify({ total_bytes: 3, chunk_bytes: 3, sha256: sha('abc') }));
    assert.equal(created.status, 201);
    const entry = created.body.upload;
    const partial = http.request({ hostname: '127.0.0.1', port: fixture.port, method: 'PUT', path: `${prefix}/${entry.id}/chunks/0`, agent: false, headers: { Origin: origin, 'X-Alorbach-Bridge-Token': 'paired', 'Content-Type': 'application/octet-stream', 'Content-Length': 3, 'X-Upload-SHA256': sha('abc') } });
    partial.on('error', () => {});
    partial.write('a');
    await waitFor(async () => (await fs.readdir(path.join(root, entry.id))).some(name => name.startsWith('.pending-')));
    let acknowledged = false;
    fixture.child.on('message', message => { if (message.type === 'shutdown-ready') acknowledged = true; });
    assert.deepStrictEqual(await stopBridgeChild(fixture.child, { graceMs: 5000, forceExitWaitMs: 5000 }), { prepared: true });
    partial.destroy();
    assert.equal(acknowledged, true);
    await waitFor(() => !alive(fixture.workerPid));
    const reopened = await RenderUploadStore.open({ root });
    const principal = `pairing:${sha('paired')}`;
    assert.equal((await reopened.status({ principal, origin, id: entry.id })).nextChunk, 0);
    await reopened.close();

    const stuckRoot = path.join(temporary, 'stuck');
    const stuck = await launch(stuckRoot, true);
    children.push(stuck.child);
    workerPids.push(stuck.workerPid);
    assert.equal((await post(stuck.port, prefix, JSON.stringify({ total_bytes: 3, sha256: sha('abc') }))).status, 201);
    let unsafeAcknowledgement = false;
    stuck.child.on('message', message => { if (message.type === 'shutdown-ready') unsafeAcknowledgement = true; });
    assert.deepStrictEqual(await stopBridgeChild(stuck.child, { graceMs: 100, forceExitWaitMs: 5000 }), { prepared: false });
    await waitFor(() => !alive(stuck.workerPid));
    assert.equal(unsafeAcknowledgement, false);
    await assert.rejects(RenderUploadStore.open({ root: stuckRoot }), error => error.code === 'STORE_LOCKED');
    console.log('bridge shutdown tests passed');
  } finally {
    // Restricted Windows sandboxes can deny taskkill's process-tree access. On
    // test failure, clean only the exact fixture PIDs we created; never enumerate
    // or terminate unrelated Node processes. This does not substitute for the
    // production tree-kill assertion above.
    for (const pid of workerPids) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    for (const child of children) if (child.exitCode === null && !child.signalCode) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

(process.argv[2] === '--child' ? childMain() : parentMain()).catch(error => { console.error(error); process.exitCode = 1; });

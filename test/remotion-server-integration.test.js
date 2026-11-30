'use strict';

const assert = require('assert');
const http = require('http');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createServer, startServer } = require('../src/server');
const { JobManager } = require('../src/job-manager');
const ORIGIN = 'http://127.0.0.1:8787';
const PREFIX = '/v1/relay/jobs/render/remotion';
const IMAGE = 'sha256:' + 'a'.repeat(64);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) {
  for (let attempt = 0; attempt < 300; attempt++) { if (predicate()) return; await wait(2); }
  throw new Error('Integration condition timed out');
}
const options = {
  backgroundRefresh: false, backends: {}, statusCache: {},
  renderCapabilities: { snapshot: async () => ({ success: true, host_probes_skipped: true }) },
  security: {
    isLocalAddress: () => true,
    normalizeOrigin(value) { try { return new URL(value).origin; } catch { return ''; } },
    getPairing: origin => origin === ORIGIN ? { token: 'owner' } : null,
    validateBridgeToken: (origin, token) => origin === ORIGIN && token === 'owner',
  },
};
function call(server, route, { method = 'GET', headers = {}, partial = false } = {}) {
  return new Promise((resolve, reject) => {
    const merged = { Origin: ORIGIN, 'X-Alorbach-Bridge-Token': 'owner', 'Content-Length': partial ? '100000' : '0', ...headers };
    for (const key of Object.keys(merged)) if (merged[key] === null) delete merged[key];
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: route, method, headers: merged, agent: false }, res => {
      const parts = []; res.on('data', part => parts.push(part));
      res.on('end', () => {
        const body = Buffer.concat(parts).toString();
        resolve({ status: res.statusCode, headers: res.headers, body: body ? JSON.parse(body) : null });
        req.destroy();
      });
    });
    req.setTimeout(2000, () => req.destroy(new Error('Remotion route waited for an unactionable body')));
    req.once('error', reject);
    if (partial) req.flushHeaders(); else req.end();
  });
}
async function listen(server) { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return server; }
function mockedGpuDocker(mode, state) {
  return (executable, values) => {
    assert.strictEqual(executable, process.execPath, 'This test never invokes Docker or a GPU');
    const args = values.slice(2);
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdin.resume(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { child.stdin.destroy(); child.stdout.destroy(); setImmediate(() => child.emit('close', -1)); return true; };
    setImmediate(() => {
      const finish = (value = '', code = 0) => { child.stdout.end(value); child.emit('close', code); };
      if (args[1] === 'create') finish('b'.repeat(64));
      else if (args[1] === 'start') {
        state.starts++;
        finish(JSON.stringify({ webgl: true, webgl2: true, readback: true,
          renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060, OpenGL)', feature_status: 'enabled' }));
      } else if (args[1] === 'inspect') finish(JSON.stringify({ Running: false, Status: 'exited', ExitCode: 0, OOMKilled: false }));
      else if (args[1] === 'rm') {
        state.cleanupStarted = true;
        state.cleanup = () => finish(mode === 'quarantine' ? '' : args.at(-1), mode === 'quarantine' ? 1 : 0);
      } else if (args[1] === 'ls') finish('', 1);
      else assert.fail('Unexpected mocked Docker operation: ' + args.join(' '));
    });
    return child;
  };
}
function developmentConfig(mode, state) {
  return { developmentEnabled: true, dockerExecutable: process.execPath, imageId: IMAGE,
    installerImageId: IMAGE, gatewayImageId: IMAGE, spawn: mockedGpuDocker(mode, state) };
}

(async () => {
  const server = await listen(createServer(options));
  try {
    const unavailable = await call(server, PREFIX + '/capabilities');
    assert.strictEqual(unavailable.status, 200);
    assert.strictEqual(unavailable.body.remotion.operational, false);
    assert.strictEqual(unavailable.body.remotion.renderer.configured, false);
    assert.strictEqual((await call(server, PREFIX + '/capabilities', { headers: { 'X-Alorbach-Bridge-Token': 'wrong' } })).status, 403);
    assert.strictEqual((await call(server, PREFIX + '?token=owner', { method: 'POST' })).status, 403);
    assert.strictEqual((await call(server, PREFIX, { method: 'POST', partial: true })).status, 503);
    const preflight = await call(server, PREFIX + '/capabilities', { method: 'OPTIONS', headers: {
      'X-Alorbach-Bridge-Token': null, 'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'x-alorbach-bridge-token',
    } });
    assert.strictEqual(preflight.status, 204);
    assert.strictEqual(preflight.headers['access-control-allow-methods'], 'GET, OPTIONS', 'Remotion-specific CORS precedes the generic handler');
    assert.strictEqual((await call(server, PREFIX + '/capabilities', { method: 'OPTIONS', headers: {
      'X-Alorbach-Bridge-Token': null, Origin: 'https://unpaired.example',
    } })).status, 403);
    const capabilities = await call(server, '/v1/relay/render/capabilities');
    assert.strictEqual(capabilities.status, 200);
    assert.strictEqual(capabilities.body.remotion_sandbox.operational, false);
    assert.strictEqual(capabilities.body.remotion_sandbox.content_verification_available, false);
  } finally { await server.prepareShutdown(); }

  // The server passes its actual production manager to the Remotion module.
  const state = { starts: 0 };
  const manager = new JobManager({ maxConcurrent: 3 });
  const queued = await listen(createServer({ ...options, jobManager: manager, remotionSandbox: developmentConfig('success', state) }));
  assert.strictEqual(queued.jobManager, manager);
  let release;
  const blocker = manager.enqueue({ type: 'render', provider: 'local-blender', resource: 'gpu' }, () => new Promise(resolve => {
    release = () => resolve({ success: true, termination_confirmed: true });
  }));
  await until(() => release);
  const probe = queued.remotionRoutes.enqueueGpuProbe({ origin: ORIGIN, token: 'owner' });
  await wait(10);
  assert.strictEqual(state.starts, 0, 'A Remotion probe cannot bypass occupied production GPU capacity');
  assert.strictEqual((await call(queued, PREFIX, { method: 'POST' })).status, 503, 'Development configuration never activates public rendering');
  release(); await blocker.promise;
  await until(() => state.cleanupStarted);
  let shutdownDone = false;
  const shutdown = queued.prepareShutdown().then(() => { shutdownDone = true; });
  assert.strictEqual(queued.waitForCleanup(), queued.closeRenderUploads(), 'All cleanup entrypoints retain one result');
  await wait(10);
  assert.strictEqual(shutdownDone, false, 'Server readiness waits for the Remotion container cleanup barrier');
  state.cleanup(); await probe.promise; await shutdown;
  assert.strictEqual(state.starts, 1);
  assert.strictEqual(queued.remotionRoutes.availability().closing, true);

  for (const closeMethod of ['prepareShutdown', 'closeRenderUploads']) {
    const state = { starts: 0 };
    const unsafe = await listen(createServer({ ...options, remotionSandbox: developmentConfig('quarantine', state) }));
    const probe = unsafe.remotionRoutes.enqueueGpuProbe({ origin: ORIGIN, token: 'owner' });
    await until(() => state.cleanupStarted);
    state.cleanup(); await probe.promise;
    await assert.rejects(unsafe[closeMethod](), { code: 'REMOTION_SHUTDOWN_UNCONFIRMED' }, closeMethod);
    if (unsafe.listening) await new Promise(resolve => unsafe.close(resolve));
  }
  const plainClose = await listen(createServer(options));
  await new Promise(resolve => plainClose.close(resolve));
  assert.strictEqual(plainClose.remotionRoutes.availability().closing, true, 'The normal HTTP close event also closes Remotion admission');
  await plainClose.waitForCleanup();

  {
    const state = { starts: 0 };
    const bare = await listen(createServer({ ...options, remotionSandbox: developmentConfig('quarantine', state) }));
    const probe = bare.remotionRoutes.enqueueGpuProbe({ origin: ORIGIN, token: 'owner' });
    await until(() => state.cleanupStarted);
    let callbackError;
    // Preserve the Node API: this callback may precede worker cleanup and is
    // not evidence of safe worker termination or persistent-store release.
    await new Promise(resolve => bare.close(error => { callbackError = error; resolve(); }));
    assert.strictEqual(callbackError, undefined);
    let cleanupSettled = false;
    const cleanup = bare.waitForCleanup();
    const rejected = assert.rejects(cleanup, { code: 'REMOTION_SHUTDOWN_UNCONFIRMED' }).then(() => { cleanupSettled = true; });
    await wait(10);
    assert.strictEqual(cleanupSettled, false, 'HTTP close may complete while real worker cleanup is pending');
    state.cleanup(); await probe.promise; await rejected;
    assert.strictEqual(bare.waitForCleanup(), cleanup, 'A bare-close failure remains observable to later callers');
    assert.strictEqual(bare.closeRenderUploads(), cleanup);
    assert.strictEqual(bare.prepareShutdown(), cleanup);
  }

  // Verify real startServer option/environment plumbing without invoking any
  // backend probe. startServer does not support port zero, so reserve a free
  // loopback port and release only this own temporary listener before startup.
  const keys = ['AI_MODEL_RELAY_REMOTION_DEVELOPMENT_ENABLED', 'AI_MODEL_RELAY_REMOTION_DOCKER', 'AI_MODEL_RELAY_REMOTION_IMAGE'];
  const previous = keys.map(key => process.env[key]);
  try {
    process.env[keys[0]] = '1'; process.env[keys[1]] = process.execPath; process.env[keys[2]] = IMAGE;
    for (const override of [undefined, {}]) {
      const portHolder = await listen(http.createServer());
      const port = portHolder.address().port;
      await new Promise(resolve => portHolder.close(resolve));
      const { server } = await startServer({ ...options, port, remotionSandbox: override, persistPairingFailures: false });
      try {
        const response = await call(server, PREFIX + '/capabilities');
        assert.strictEqual(response.body.remotion.renderer.configured, override === undefined, 'Explicit options override environment configuration');
        assert.strictEqual(response.body.remotion.operational, false);
      } finally { await server.prepareShutdown(); }
    }
  } finally {
    keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
  }
  console.log('Remotion server routing, paired CORS, environment/options, shared GPU scheduling and all shutdown integration paths passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

'use strict';

const assert = require('assert');
const http = require('http');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createServer, startServer } = require('../src/server');
const { JobManager } = require('../src/job-manager');
const { createRemotionSandbox } = require('../src/render-remotion-sandbox');
const { createStartupRemotionProbe, APPROVED_REMOTION_PROBE_IMAGE_ID } = require('../src/operator-gpu-coordinator');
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
function mockedGpuDocker(mode, state, image = IMAGE) {
  return (executable, values) => {
    assert.strictEqual(executable, process.execPath, 'This test never invokes Docker or a GPU');
    const args = values.slice(2);
    (state.commands ||= []).push(args);
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdin.resume(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { child.stdin.destroy(); child.stdout.destroy(); setImmediate(() => child.emit('close', -1)); return true; };
    setImmediate(() => {
      const finish = (value = '', code = 0) => { child.stdout.end(value); child.emit('close', code); };
      if (args[0] === 'image' && args[1] === 'inspect') {
        assert.strictEqual(args.at(-1), image);
        finish(mode === 'image-mismatch' ? 'sha256:' + 'c'.repeat(64) : image);
      } else if (args[1] === 'create') finish('b'.repeat(64));
      else if (args[1] === 'start') {
        state.starts++;
        if (mode === 'strict-interrupted') { child.stdout.end(); child.emit('close', null, 'SIGKILL'); return; }
        finish(JSON.stringify({ webgl: true, webgl2: true, readback: true,
          renderer: 'ANGLE (NVIDIA, private hardware fixture, OpenGL)', feature_status: 'enabled' }));
      } else if (args[1] === 'inspect' && args.includes('--format')) {
        finish(JSON.stringify({ Running: false, Status: 'exited', ExitCode: 0, OOMKilled: false }));
      } else if (args[1] === 'inspect') {
        finish(JSON.stringify([{
          Image: image, Path: '/usr/bin/python3', Args: ['/opt/relay/bootstrap.py'],
          Config: { User: '10001:10001', Healthcheck: { Test: ['NONE'] }, Env: [
            'RELAY_REMOTION_MODE=probe', 'RELAY_REMOTION_SETTINGS={}', 'NVIDIA_DRIVER_CAPABILITIES=graphics,utility,compute',
            'HOME=/tmp/home', 'XDG_CACHE_HOME=/tmp/cache', 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
            ...(mode === 'strict-env' ? ['TOKEN=private'] : []),
          ] },
          HostConfig: { Runtime: 'runc', NetworkMode: 'none', PidMode: mode === 'strict-pid' ? 'host' : '', IpcMode: 'private',
            CgroupnsMode: 'private', Init: false, Privileged: false, ReadonlyRootfs: true, CapDrop: ['ALL'],
            SecurityOpt: ['no-new-privileges=true'], DeviceRequests: [{ Driver: '', DeviceIDs: ['0'], Count: 0, Capabilities: [['gpu']], Options: {} }],
            Memory: 5 * 1024 ** 3, MemorySwap: 5 * 1024 ** 3, PidsLimit: 256, NanoCpus: 2000000000,
            Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=4g,mode=1777' }, LogConfig: { Type: 'none' } },
          Mounts: [], NetworkSettings: { Networks: { none: {} } },
        }]));
      }
      else if (args[1] === 'rm') {
        state.cleanupStarted = true;
        state.cleanup = () => finish(mode === 'quarantine' ? '' : args.at(-1), mode === 'quarantine' ? 1 : 0);
      } else if (args[1] === 'ls') finish(mode === 'strict-leftover' ? 'b'.repeat(64) : '', mode === 'quarantine' ? 1 : 0);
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
    assert.strictEqual(server.operatorRemotionProbeStatus().outcome, 'disabled');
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

  for (const [mode, expected, starts] of [['strict-success', 'passed', 1], ['image-mismatch', 'image_unverified', 0],
    ['strict-pid', 'failed', 0], ['strict-env', 'failed', 0], ['strict-leftover', 'quarantined', 1], ['strict-interrupted', 'quarantined', 1]]) {
    const state = { starts: 0 };
    const manager = new JobManager({ maxConcurrent: 2 });
    const renderer = createRemotionSandbox({ enabled: true, dockerExecutable: process.execPath, imageId: IMAGE, spawn: mockedGpuDocker(mode, state) });
    const evidence = [];
    const operation = createStartupRemotionProbe({ jobManager: manager, enabled: true, imageId: IMAGE, approvedImageId: IMAGE,
      runProbe: (imageId, session) => renderer.probeGpuForOperator(imageId, session), report: result => evidence.push(result) });
    const result = operation.start();
    assert.strictEqual(operation.start(), result, 'Startup reserves a single job once');
    const [gpuJob] = manager.running.values();
    assert.strictEqual(gpuJob.resource, 'gpu');
    assert.strictEqual(gpuJob.requireTerminationConfirmation, true);
    if (mode !== 'image-mismatch') {
      await until(() => state.cleanupStarted);
      const foreign = manager.enqueue({ provider: 'local-asr' }, () => ({ success: true, termination_confirmed: true }));
      assert.strictEqual(manager.queue[0].id, foreign.id);
      assert.strictEqual(manager.running.size, 1);
      assert.strictEqual(operation.status().outcome, 'running');
      state.cleanup();
      if (expected === 'quarantined') manager.cancel(foreign.id);
      await Promise.all([foreign.promise, result]);
      const name = state.commands.find(args => args[1] === 'create').find(item => item.startsWith('relay-remotion-'));
      assert.ok(state.commands.some(args => args.join(' ').includes(`name=^/${name}$`)), 'Exact container absence is required even after successful rm');
    }
    assert.strictEqual((await result).outcome, expected);
    assert.strictEqual(state.starts, starts);
    assert.strictEqual(evidence.length, 1);
    assert.deepStrictEqual(Object.keys(evidence[0]).sort(), ['elapsed_ms', 'outcome', 'publication_approved', 'termination_confirmed', 'test']);
    assert.ok(!JSON.stringify(evidence).includes('private hardware fixture'));
    assert.strictEqual(renderer.availability().gpu_probe, null, 'Operator evidence remains local');
    if (expected === 'quarantined') {
      assert.strictEqual(manager.running.get(gpuJob.id).status, 'quarantined');
      await assert.rejects(operation.close(), { code: 'REMOTION_OPERATOR_GPU_SHUTDOWN_UNCONFIRMED' });
    } else {
      assert.strictEqual(manager.running.size, 0);
      await operation.close();
    }
  }
  {
    const receipt = require('../docs/remotion-operator-probe-image.json');
    assert.strictEqual(receipt.image_id, APPROVED_REMOTION_PROBE_IMAGE_ID);
    assert.strictEqual(receipt.gpu_requested, false);
    const state = { starts: 0 };
    const server = await listen(createServer({ ...options, operatorRemotionGpuProbe: true,
      remotionSandbox: { dockerExecutable: process.execPath, imageId: APPROVED_REMOTION_PROBE_IMAGE_ID,
        spawn: mockedGpuDocker('strict-success', state, APPROVED_REMOTION_PROBE_IMAGE_ID) } }));
    try {
      await until(() => state.cleanupStarted);
      const [job] = server.jobManager.running.values();
      assert.strictEqual(job.type, 'operator-gpu-acceptance');
      assert.strictEqual(job.requireTerminationConfirmation, true);
      const response = await call(server, PREFIX + '/capabilities');
      assert.strictEqual(response.body.remotion.operational, false);
      assert.strictEqual(response.body.remotion.renderer.gpu_probe, null);
      assert.strictEqual((await call(server, PREFIX, { method: 'POST' })).status, 503);
      assert.throws(() => server.remotionRoutes.enqueueGpuProbe({ origin: ORIGIN, token: 'owner' }), /remotion_development_unavailable/);
      state.cleanup();
      await until(() => server.operatorRemotionProbeStatus().outcome === 'passed');
      assert.strictEqual(state.starts, 1);
      assert.strictEqual(server.jobManager.running.size, 0);
    } finally {
      state.cleanup?.();
      await server.prepareShutdown();
    }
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
  const keys = ['AI_MODEL_RELAY_REMOTION_DEVELOPMENT_ENABLED', 'AI_MODEL_RELAY_REMOTION_DOCKER', 'AI_MODEL_RELAY_REMOTION_IMAGE',
    'AI_MODEL_RELAY_OPERATOR_REMOTION_GPU_PROBE_ONCE'];
  const previous = keys.map(key => process.env[key]);
  try {
    process.env[keys[0]] = '1'; process.env[keys[1]] = process.execPath; process.env[keys[2]] = IMAGE;
    process.env[keys[3]] = '1';
    for (const override of [undefined, {}]) {
      const portHolder = await listen(http.createServer());
      const port = portHolder.address().port;
      await new Promise(resolve => portHolder.close(resolve));
      const { server } = await startServer({ ...options, port, remotionSandbox: override, persistPairingFailures: false });
      try {
        const response = await call(server, PREFIX + '/capabilities');
        assert.strictEqual(response.body.remotion.renderer.configured, override === undefined, 'Explicit options override environment configuration');
        assert.strictEqual(response.body.remotion.operational, false);
        assert.strictEqual(server.operatorRemotionProbeStatus().outcome, APPROVED_REMOTION_PROBE_IMAGE_ID
          ? (override === undefined ? 'image_unverified' : 'configuration_required') : 'acceptance_required');
        assert.strictEqual(server.jobManager.queue.length + server.jobManager.running.size, 0);
      } finally { await server.prepareShutdown(); }
    }
    process.env[keys[3]] = 'd3d12';
    const portHolder = await listen(http.createServer());
    const port = portHolder.address().port;
    await new Promise(resolve => portHolder.close(resolve));
    const jobManager = new JobManager();
    let finish;
    const existing = jobManager.enqueue({ resource: 'gpu' }, () => new Promise(resolve => { finish = resolve; }));
    const { server } = await startServer({ ...options, port, jobManager, remotionSandbox: {}, persistPairingFailures: false });
    try {
      assert.equal(server.jobManager, jobManager);
      assert.equal(server.operatorRemotionProbeStatus().test, 'remotion-d3d12-webgl');
      assert.equal(server.operatorRemotionProbeStatus().outcome, 'busy');
      assert.equal(jobManager.running.get(existing.id).cancelled, false);
      assert.equal(jobManager.queue.length, 0);
      const { body } = await call(server, PREFIX + '/capabilities');
      assert.equal(body.remotion.operational, false);
      assert.equal(body.remotion.renderer.configured, false);
    } finally {
      finish({ success: true, termination_confirmed: true });
      await existing.promise;
      await server.prepareShutdown();
    }
  } finally {
    keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
  }
  console.log('Remotion server routing, paired CORS, environment/options, shared GPU scheduling and all shutdown integration paths passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

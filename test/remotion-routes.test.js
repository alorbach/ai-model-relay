'use strict';
const assert = require('assert');
const http = require('http');
const { JobManager } = require('../src/job-manager');
const { createRemotionRoutes, remotionConfigFromEnv } = require('../src/render-remotion-routes');
const ORIGIN = 'http://127.0.0.1:8787';
const PREFIX = '/v1/relay/jobs/render/remotion';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  const manager = new JobManager({ maxConcurrent: 3 });
  let probes = 0, release;
  const security = { normalizeOrigin(value) { try { return new URL(value).origin; } catch { return ''; } },
    getPairing: origin => origin === ORIGIN ? { token: 'owner' } : null,
    validateBridgeToken: (origin, token) => origin === ORIGIN && token === 'owner' };
  const sandbox = { availability: () => ({ operational: true, quarantined: false }), async probeGpu() {
    probes++; return { success: true, termination_confirmed: true };
  } };
  const installer = { availability: () => ({ transport: 'unix', configured: true, quarantined: false }) };
  const routes = createRemotionRoutes({ config: { developmentEnabled: true }, jobManager: manager, security, sandbox, installer,
    requirePairing(req, res, actualSecurity) { assert.strictEqual(actualSecurity, security); return req.headers.origin; } });
  const server = http.createServer((req, res) => routes.handle(req, res).then(handled => { if (!handled) { res.writeHead(404); res.end('{}'); } }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const call = (path, method = 'GET', headers = {}) => new Promise((resolve, reject) => {
    const outgoingHeaders = { Origin: ORIGIN, 'X-Alorbach-Bridge-Token': 'owner', 'Content-Length': '0', ...headers };
    for (const key of Object.keys(outgoingHeaders)) if (outgoingHeaders[key] === null) delete outgoingHeaders[key];
    const request = http.request({ hostname: '127.0.0.1', port: server.address().port, path, method,
      headers: outgoingHeaders }, response => {
      const parts = []; response.on('data', chunk => parts.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: parts.length ? JSON.parse(Buffer.concat(parts).toString()) : null }));
    });
    request.once('error', reject); request.end();
  });
  try {
    const preflightHeaders = { 'X-Alorbach-Bridge-Token': null, 'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'content-type, x-alorbach-bridge-token', 'Access-Control-Request-Private-Network': 'true' };
    const preflight = await call(PREFIX + '/capabilities', 'OPTIONS', preflightHeaders);
    assert.strictEqual(preflight.status, 204, 'Canonical paired-origin preflight needs no token');
    assert.strictEqual(preflight.body, null);
    assert.strictEqual(preflight.headers['access-control-allow-origin'], ORIGIN);
    assert.strictEqual(preflight.headers['access-control-allow-methods'], 'GET, OPTIONS');
    assert.strictEqual(preflight.headers['access-control-allow-headers'], 'Content-Type, X-Alorbach-Bridge-Token');
    assert.strictEqual(preflight.headers['access-control-allow-private-network'], 'true');
    assert.strictEqual((await call(PREFIX, 'OPTIONS', { ...preflightHeaders, 'Access-Control-Request-Method': 'POST' })).status, 204);
    assert.strictEqual((await call(PREFIX + '/capabilities', 'OPTIONS', { ...preflightHeaders, 'Access-Control-Request-Method': 'DELETE' })).status, 400);
    assert.strictEqual((await call(PREFIX + '/capabilities', 'OPTIONS', { ...preflightHeaders, 'Access-Control-Request-Headers': 'Authorization' })).status, 400);
    assert.strictEqual((await call(PREFIX + '/capabilities', 'OPTIONS', { ...preflightHeaders, 'Access-Control-Request-Headers': 'X-Unknown' })).status, 400);
    assert.strictEqual((await call(PREFIX + '/capabilities', 'OPTIONS', { ...preflightHeaders, Origin: ORIGIN + '/' })).status, 403);
    const unpaired = await call(PREFIX + '/capabilities', 'OPTIONS', { ...preflightHeaders, Origin: 'https://unpaired.example' });
    assert.strictEqual(unpaired.status, 403);
    assert.strictEqual(unpaired.headers['access-control-allow-origin'], undefined);
    assert.strictEqual((await call(PREFIX + '?token=owner', 'OPTIONS', preflightHeaders)).status, 403);
    assert.strictEqual((await call(PREFIX + '/unknown', 'OPTIONS', preflightHeaders)).status, 404);
    assert.strictEqual((await call(PREFIX + '/capabilities', 'GET', { 'X-Alorbach-Bridge-Token': 'invalid' })).status, 403);
    assert.strictEqual((await call(PREFIX + '?token=owner', 'POST')).status, 403);
    assert.strictEqual((await call(PREFIX, 'POST', { Authorization: 'Bearer owner' })).status, 403);
    assert.strictEqual((await call(PREFIX, 'POST', { Origin: ORIGIN + '/' })).status, 403);
    const status = await call(PREFIX + '/capabilities');
    assert.strictEqual(status.status, 200);
    assert.strictEqual(status.body.remotion.operational, false, 'Even an injected successful renderer cannot bypass public acceptance');
    assert.strictEqual((await call(PREFIX, 'POST')).status, 503);
    assert.strictEqual((await call(PREFIX + '/00000000-0000-4000-8000-000000000001')).status, 404);
    assert.strictEqual(probes, 0, 'HTTP callers cannot trigger GPU probes');
    const blocker = manager.enqueue({ type: 'render', resource: 'gpu', provider: 'local-blender' }, () => new Promise(resolve => {
      release = () => resolve({ success: true, termination_confirmed: true });
    }));
    while (!release) await delay(1);
    const probe = routes.enqueueGpuProbe({ origin: ORIGIN, token: 'owner' });
    await delay(10);
    assert.strictEqual(probes, 0, 'Probe waits behind existing production GPU work');
    release(); await blocker.promise; await probe.promise;
    assert.strictEqual(probes, 1);
    assert.throws(() => routes.enqueueGpuProbe({ origin: ORIGIN, token: 'invalid' }));
    assert.strictEqual((await routes.close()).ready, true);
    assert.strictEqual((await call(PREFIX + '/capabilities')).status, 503);
    assert.throws(() => routes.enqueueGpuProbe({ origin: ORIGIN, token: 'owner' }));
    assert.strictEqual(remotionConfigFromEnv({ AI_MODEL_RELAY_REMOTION_ENABLED: '1' }).developmentEnabled, false);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  {
    const manager = new JobManager({ maxConcurrent: 3 });
    let cleanup, cancelled = false, started = false;
    const cleanupPending = new Promise(resolve => { cleanup = resolve; });
    const waiting = createRemotionRoutes({ config: { developmentEnabled: true }, jobManager: manager, security, installer,
      sandbox: { availability: () => ({ quarantined: false }), async probeGpu(session) {
        started = true;
        session.signal.addEventListener('abort', () => { cancelled = true; }, { once: true });
        await cleanupPending;
        return { success: false, termination_confirmed: true };
      } } });
    const probe = waiting.enqueueGpuProbe({ origin: ORIGIN, token: 'owner' });
    while (!started) await delay(1);
    let closed = false;
    const closing = waiting.close().then(result => { closed = true; return result; });
    await delay(10);
    assert.strictEqual(cancelled, true);
    assert.strictEqual(closed, false, 'Shutdown waits for the running worker cleanup barrier');
    cleanup(); await probe.promise;
    assert.deepStrictEqual(await closing, { ready: true });
  }
  for (const failure of ['negative-termination', 'worker-rejected', 'worker-quarantined', 'renderer-quarantined', 'installer-quarantined']) {
    let resolveWorker, rejectWorker;
    const result = new Promise((resolve, reject) => { resolveWorker = resolve; rejectWorker = reject; });
    const registry = { availability: () => ({ quarantined: failure === 'installer-quarantined' }) };
    const renderer = { availability: () => ({ quarantined: failure === 'renderer-quarantined' }), probeGpu: () => result };
    // Model the scheduler's completion contract directly so rejection and
    // explicit quarantine results are tested separately from conversion logic.
    const fakeManager = { enqueue() { return { id: 1, promise: result }; }, cancel() {} };
    const routes = createRemotionRoutes({ config: { developmentEnabled: true }, jobManager: fakeManager, security, sandbox: renderer, installer: registry });
    routes.enqueueGpuProbe({ origin: ORIGIN, token: 'owner' });
    const closing = routes.close();
    const rejected = assert.rejects(closing, { code: 'REMOTION_SHUTDOWN_UNCONFIRMED' }, failure);
    if (failure === 'worker-rejected') rejectWorker(new Error('worker lost'));
    else resolveWorker({ success: false, termination_confirmed: failure !== 'negative-termination', quarantined: failure === 'worker-quarantined' });
    await rejected;
    assert.strictEqual(routes.close(), closing, 'Repeated shutdown retains the same failed confirmation');
  }
  console.log('Remotion authenticated fail-closed API and shared production GPU queue probe tests passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

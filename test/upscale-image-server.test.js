'use strict';
const assert = require('assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { createUpscaleImageRoutes } = require('../src/upscale-image-routes');
const { IMAGE_ID, WORKER_SHA256, MODELS } = require('../src/upscale-image-sandbox');
const { png, payload } = require('../scripts/upscale-image-acceptance');

// Load the real server with only the Docker execution dependency replaced.
// Keep its routing, pairing, manager, adapter, and lifecycle implementations.
const serverPath = require.resolve('../src/server');
const isolated = new Module(serverPath, module);
isolated.filename = serverPath;
isolated.paths = Module._nodeModulePaths(path.dirname(serverPath));
let starts = 0, closes = 0, execution;
const sandbox = { availability: () => ({ execution_configured: true }), async run(request, session) {
  starts++;
  if (execution) return execution(request, session);
  const bytes = png(request.output_print.width, request.output_print.height);
  return { success: true, termination_confirmed: true, local_job_id: session.jobId,
    artifact: { mime_type: 'image/png', bytes }, response: { model: request.model, output: request.output_print } };
} };
isolated.require = name => name === 'http' ? { ...http, createServer(...args) {
  const server = http.createServer(...args), listen = server.listen;
  // Keep startServer's real startup path while reserving a collision-free port.
  server.listen = function(...parameters) { parameters[0] = 0; return listen.apply(this, parameters); };
  return server;
} } : name === './upscale-image-routes' ? {
  ...require('../src/upscale-image-routes'),
  createUpscaleImageRoutes: options => {
    const routes = createUpscaleImageRoutes({ ...options, sandbox });
    return { ...routes, close() { closes++; return routes.close(); } };
  },
} : Module.prototype.require.call(isolated, name);
isolated._compile(fs.readFileSync(serverPath, 'utf8'), serverPath);
const { createServer, startServer } = isolated.exports;
const origin = 'https://image-server.example';
const security = {
  MAX_BODY_BYTES: 12 * 1024 ** 2,
  isLocalAddress: () => true,
  normalizeOrigin: value => { try { return new URL(value).origin; } catch { return ''; } },
  getPairing: value => value === origin ? { token: 'owner' } : null,
  validateBridgeToken: (value, token) => value === origin && ['owner', 'other'].includes(token),
};
const config = { enforceSandbox: true, enabled: true, imageId: IMAGE_ID,
  validationEvidence: { image_id: IMAGE_ID, worker_sha256: WORKER_SHA256, cuda_verified: true,
    integrity_verified: true, owner_binding_verified: true, cancellation_verified: true } };
let hostCalls = 0, hostExecution, lastHostRequest;
const backends = {
  resolve: () => ({ driver: { id: 'local-upscale', label: 'Legacy host' } }),
  async run(type, request, session) {
    hostCalls++;
    lastHostRequest = request;
    if (hostExecution) return hostExecution(request, session);
    return { success: true, local_job_id: session.jobId, response: { output: { width: 2, height: 2 } },
      artifact: { mime_type: 'image/png', bytes: Buffer.from('legacy-image') } };
  },
};
async function harness(imageUpscaleSandbox, useStartup = false) {
  const options = { imageUpscaleSandbox, security, backends, backgroundRefresh: false,
    statusCache: { sync() {} }, renderCapabilities: { snapshot: async () => ({ success: true }) },
    relaySettings: { settings: () => ({ defaults: { upscale: MODELS[2] }, blender: {} }) },
  };
  const server = useStartup ? (await startServer(options)).server : createServer(options);
  if (!useStartup) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  function call(target, body = Buffer.alloc(0), method = 'POST', headers = {}) {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: target, method,
        headers: { Origin: origin, 'X-Alorbach-Bridge-Token': 'owner', 'Content-Type': 'application/json', 'Content-Length': bytes.length, ...headers } }, res => {
        const parts = []; res.on('data', chunk => parts.push(chunk)); res.on('error', reject);
        res.on('end', () => { const data = Buffer.concat(parts); resolve({ status: res.statusCode, headers: res.headers,
          body: res.headers['content-type'] === 'image/png' ? data : JSON.parse(data.toString() || '{}') }); });
      });
      req.on('error', reject); req.end(bytes);
    });
  }
  function signed(id, request = payload(2), headers = {}) {
    const { source_bytes, source_mime_type, ...metadata } = request;
    return call('/v1/relay/jobs/upscale', source_bytes, 'POST', { 'Content-Type': source_mime_type,
      'X-Alorbach-Request-Id': id, 'X-Alorbach-Job-Token': 'signed', 'X-Alorbach-Request-Hash': 'hash',
      'X-Alorbach-Upscale-Payload': Buffer.from(JSON.stringify(metadata)).toString('base64url'), ...headers });
  }
  return { server, call, signed, close: () => server.prepareShutdown() };
}
(async () => {
  const disabled = await harness();
  try {
    const capability = await disabled.call('/v1/relay/render/capabilities', undefined, 'GET');
    assert.equal(capability.body.image_upscale_sandbox.enforce_sandbox, false);
    const legacy = await disabled.signed('legacy'); assert.equal(legacy.status, 200);
    assert.equal(hostCalls, 1); assert.equal(starts, 0);
    const artifact = await disabled.call(legacy.body.artifact_url, undefined, 'GET');
    assert.equal(artifact.body.toString(), 'legacy-image');
  } finally { await disabled.close(); }

  const enforced = await harness(config);
  try {
    const capability = await enforced.call('/v1/relay/render/capabilities', undefined, 'GET');
    assert.equal(capability.body.image_upscale_sandbox.operational, true);
    const source = { ...payload(2) }; delete source.model;
    const success = await enforced.signed('sandbox-image', source, { Prefer: 'respond-async' });
    assert.equal(success.status, 200); assert.equal(success.body.response.model, MODELS[2]);
    assert.equal(success.body.gateway_completion.job_token, 'signed');
    assert.equal(starts, 1); assert.equal(hostCalls, 1);
    const artifact = await enforced.call(success.body.artifact_url, undefined, 'GET');
    assert.equal(artifact.status, 200); assert.ok(Buffer.isBuffer(artifact.body));
    assert.equal((await enforced.call(success.body.artifact_url, undefined, 'GET', { 'X-Alorbach-Bridge-Token': 'other' })).status, 404);
    assert.equal(enforced.server.jobManager.artifactByRequestId('sandbox-image', origin), null);
    assert.equal((await enforced.signed('denied', payload(2), { 'X-Alorbach-Bridge-Token': 'invalid' })).status, 403);
    // The existing async video alias retains precedence over image routing.
    const video = await enforced.call('/v1/relay/jobs/upscale', {}, 'POST', { Prefer: 'respond-async' });
    assert.equal(video.status, 400); assert.equal(video.body.code, 'upscale_request_invalid');
    assert.equal(starts, 1); assert.equal(hostCalls, 1);
  } finally { await enforced.close(); }

  const gated = await harness({ ...config, enabled: false });
  try {
    const result = await gated.signed('gated');
    assert.equal(result.status, 503); assert.equal(result.body.code, 'local_upscale_sandbox_unavailable');
    assert.equal(hostCalls, 1);
  } finally { await gated.close(); }

  const isImageUpscaleVariable = name => name.startsWith('AI_MODEL_RELAY_IMAGE_UPSCALE_');
  const previous = Object.fromEntries(Object.entries(process.env).filter(([name]) => isImageUpscaleVariable(name)));
  try {
    for (const name of Object.keys(process.env).filter(isImageUpscaleVariable)) delete process.env[name];
    process.env.AI_MODEL_RELAY_IMAGE_UPSCALE_ENFORCE_SANDBOX = '1';
    process.env.AI_MODEL_RELAY_IMAGE_UPSCALE_ENABLED = '1';
    const startup = await harness(undefined, true);
    try {
      const capability = await startup.call('/v1/relay/render/capabilities', undefined, 'GET');
      assert.equal(capability.body.image_upscale_sandbox.enabled, true);
      assert.equal(capability.body.image_upscale_sandbox.enforce_sandbox, true);
      assert.equal(capability.body.image_upscale_sandbox.operational, false);
      assert.equal((await startup.signed('env-gated')).status, 503);
      assert.equal(hostCalls, 1);
    } finally { await startup.close(); }
  } finally {
    for (const name of Object.keys(process.env).filter(isImageUpscaleVariable)) delete process.env[name];
    Object.assign(process.env, previous);
  }

  // The actual server retains unmigrated host execution under the enforced
  // image gate. The adapter must not consume the source before legacy reads it.
  const transitioning = await harness(config);
  const previousHostCalls = hostCalls, previousSandboxStarts = starts;
  try {
    const capability = (await transitioning.call('/v1/relay/render/capabilities', undefined, 'GET')).body.image_upscale_sandbox;
    assert.equal(capability.enforce_sandbox, true);
    assert.equal(capability.host_fallback_scope, 'after_sandbox_admission');
    assert.equal(capability.host_fallback_after_sandbox_admission, false);
    assert.equal(capability.transition_host_for_unmigrated_models, true);
    const unmigrated = { ...payload(2), model: 'model-relay:local-upscale:swinir-classical-x2' };
    assert.ok(capability.unmigrated_models.includes(unmigrated.model));
    const legacy = await transitioning.signed('unmigrated-host-image', unmigrated);
    assert.equal(legacy.status, 200);
    assert.equal(hostCalls, previousHostCalls + 1);
    assert.equal(starts, previousSandboxStarts);
    assert.equal(lastHostRequest.model, unmigrated.model);
    assert.deepEqual(lastHostRequest.source_bytes, unmigrated.source_bytes);
    assert.equal(lastHostRequest.source_mime_type, unmigrated.source_mime_type);
    assert.deepEqual(lastHostRequest.crop_pixels, unmigrated.crop_pixels);
    assert.equal((await transitioning.call(legacy.body.artifact_url, undefined, 'GET')).body.toString(), 'legacy-image');

    let beganHost;
    const hostStarted = new Promise(resolve => { beganHost = resolve; });
    hostExecution = async (request, session) => {
      beganHost();
      if (!session.signal.aborted) await new Promise(resolve => session.signal.addEventListener('abort', resolve, { once: true }));
      return { success: false, category: 'cancelled', termination_confirmed: true };
    };
    const pending = transitioning.signed('unmigrated-host-cancel', unmigrated);
    await hostStarted;
    assert.equal((await transitioning.call('/v1/relay/jobs/upscale/cancel', { request_id: 'unmigrated-host-cancel' })).status, 200);
    assert.equal((await pending).body.success, false);
    assert.equal(hostCalls, previousHostCalls + 2);
    assert.equal(starts, previousSandboxStarts);
  } finally { hostExecution = null; await transitioning.close(); }

  // Server shutdown must await the adapter's admitted GPU work and cleanup.
  let began, release;
  const started = new Promise(resolve => { began = resolve; });
  const cleanup = new Promise(resolve => { release = resolve; });
  execution = async (request, session) => { began(); await cleanup; assert.equal(session.signal.aborted, true);
    return { success: false, category: 'cancelled', termination_confirmed: true }; };
  const active = await harness(config);
  const request = active.signed('shutdown-image').catch(() => null);
  await started;
  let settled = false;
  const shutdown = active.close().then(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(settled, false); release(); await shutdown; await request;
  assert.ok(closes >= 4);
  console.log('image upscale server: disabled legacy, sandbox routing, owner artifacts, video precedence, fail-closed and shutdown passed');
})().catch(error => { console.error(error); process.exitCode = 1; });

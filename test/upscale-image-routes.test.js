'use strict';
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const { JobManager } = require('../src/job-manager');
const { createUpscaleImageRoutes, imageUpscaleConfigFromEnv } = require('../src/upscale-image-routes');
const { IMAGE_ID, WORKER_SHA256, CANDIDATE_IMAGE_ID, CANDIDATE_WORKER_SHA256 } = require('../src/upscale-image-sandbox');
const { APISR_MODEL, createRestrictedUseAcknowledgement } = require('../src/upscale-image-consent');
const { png, payload } = require('../scripts/upscale-image-acceptance');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { resolve, promise }; };
const config = { enforceSandbox: true, enabled: true, imageId: IMAGE_ID, validationEvidence: { image_id: IMAGE_ID, worker_sha256: WORKER_SHA256,
  cuda_verified: true, integrity_verified: true, owner_binding_verified: true, cancellation_verified: true } };
async function harness(sandbox, overrides = {}) {
  const jobManager = new JobManager({ maxConcurrent: 3, cancelGraceMs: 10 });
  const security = { normalizeOrigin: value => { try { return new URL(value).origin; } catch { return ''; } }, isLocalAddress: req => req.socket.remoteAddress === '127.0.0.1',
    getPairing: origin => ['https://images.example', 'https://other.example'].includes(origin),
    validateBridgeToken: (origin, token) => origin === 'https://images.example' && ['owner', 'other'].includes(token) || origin === 'https://other.example' && token === 'foreign' };
  const requirePairing = (req, res) => { if (security.validateBridgeToken(req.headers.origin, req.headers['x-alorbach-bridge-token'])) return req.headers.origin; res.writeHead(403); res.end('{}'); return null; };
  const routes = createUpscaleImageRoutes({ config, jobManager, security, requirePairing, getDefaultModel: () => 'model-relay:local-upscale:realesrgan-x2plus', sandbox, ...overrides });
  let fallthrough = 0;
  const server = http.createServer(async (req, res) => {
    try { const url = new URL(req.url, 'http://localhost'); if (overrides.precedingRoutes && await overrides.precedingRoutes.handle(req, res, url)) return; if (await routes.handle(req, res, url)) return; fallthrough++; const blocks = []; for await (const block of req) blocks.push(block); res.writeHead(418); res.end(JSON.stringify({ source_checksum: crypto.createHash('sha256').update(Buffer.concat(blocks)).digest('hex') })); }
    catch (error) { console.error(error); res.destroy(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  function call(target, body = Buffer.alloc(0), { method = 'POST', token = 'owner', origin = 'https://images.example', headers = {} } = {}) {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: target, method, headers: { Origin: origin, 'X-Alorbach-Bridge-Token': token, 'Content-Type': 'application/json', 'Content-Length': bytes.length, ...headers } }, res => {
        const parts = []; res.on('data', block => parts.push(block)); res.on('error', reject); res.on('end', () => { const data = Buffer.concat(parts); resolve({ status: res.statusCode, headers: res.headers, body: res.headers['content-type'] === 'image/png' ? data : JSON.parse(data.toString() || '{}') }); });
      }); req.on('error', reject); req.end(bytes);
    });
  }
  function signed(id, request = payload(2), options = {}) {
    const { source_bytes, source_mime_type, ...metadata } = request;
    return call('/v1/relay/jobs/upscale', source_bytes, { ...options, headers: { 'Content-Type': source_mime_type, 'X-Alorbach-Request-Id': id, 'X-Alorbach-Job-Token': 'signed-job-token', 'X-Alorbach-Request-Hash': 'signed-request-hash', 'X-Alorbach-Upscale-Payload': Buffer.from(JSON.stringify(metadata)).toString('base64url'), ...options.headers } });
  }
  return { routes, jobManager, call, signed, port: server.address().port, get fallthrough() { return fallthrough; }, async close() { try { await routes.close(); } finally { await new Promise(resolve => server.close(resolve)); } } };
}
async function tests() {
  assert.strictEqual(imageUpscaleConfigFromEnv({}).enforceSandbox, false);
  let runs = 0, cleanup;
  const sandbox = { availability: () => ({ execution_configured: true }), async run(request, session) {
    runs++;
    if (cleanup) await cleanup.promise;
    if (session.signal.aborted) return { success: false, category: 'cancelled', termination_confirmed: true };
    const bytes = png(request.output_print.width, request.output_print.height);
    return { success: true, termination_confirmed: true, local_job_id: session.jobId, artifact: { mime_type: 'image/png', bytes },
      response: { model: request.model, local_unmetered: true, output: { ...request.output_print, checksum: crypto.createHash('sha256').update(bytes).digest('hex') } } };
  } };
  const h = await harness(sandbox);
  try {
    const availability = h.routes.availability();
    assert.strictEqual(availability.host_fallback, false);
    assert.strictEqual(availability.host_fallback_scope, 'after_sandbox_admission');
    assert.strictEqual(availability.host_fallback_after_sandbox_admission, false);
    assert.strictEqual(availability.transition_host_for_unmigrated_models, true);
    assert.strictEqual(availability.unmigrated_models.length, 6);
    assert.ok(availability.unmigrated_models.includes('model-relay:local-upscale:swinir-classical-x2'));
    assert.ok(!availability.unmigrated_models.includes(payload(2).model));
    assert.strictEqual((await h.call('/v1/relay/jobs/upscale', Buffer.alloc(0), { method: 'OPTIONS', token: '' })).status, 204);
    assert.strictEqual((await h.signed('auth', payload(2), { token: 'bad' })).status, 403);
    assert.strictEqual((await h.signed('query', payload(2), { headers: { 'X-Alorbach-Bridge-Token': '' } })).status, 403);
    assert.strictEqual((await h.call('/v1/relay/jobs/upscale?bridge_token=owner')).status, 400);
    for (const suffix of ['swinir-classical-x2', 'drct-classical-x2', 'drct-classical-x4', 'hat-s-classical-x2', 'hat-s-classical-x4', 'apisr-anime-x2']) {
      const source = payload(2);
      const legacy = await h.signed('unmigrated', { ...source, model: 'model-relay:local-upscale:' + suffix });
      assert.strictEqual(legacy.status, 418, 'Unmigrated models retain the legacy route.');
      assert.strictEqual(legacy.body.source_checksum, crypto.createHash('sha256').update(source.source_bytes).digest('hex'), 'Legacy route receives the complete original request bytes.');
    }
    assert.strictEqual((await h.signed('provider', { ...payload(2), provider: 'evil' })).status, 503);
    assert.strictEqual((await h.signed('unknown-model', { ...payload(2), model: 'constructor' })).status, 503);
    assert.strictEqual((await h.signed('checksum', { ...payload(2), source_checksum: '0'.repeat(64) })).status, 400);
    assert.strictEqual(runs, 0);
    const success = await h.signed('complete'); assert.strictEqual(success.status, 200);
    assert.strictEqual(success.body.gateway_completion.job_token, 'signed-job-token'); assert.strictEqual(success.body.gateway_completion.request_hash, 'signed-request-hash');
    assert.deepStrictEqual(success.body.gateway_completion.result, success.body.response);
    const downloaded = await h.call(success.body.artifact_url, undefined, { method: 'GET' }); assert.strictEqual(downloaded.status, 200); assert.ok(Buffer.isBuffer(downloaded.body));
    const artifactPreflight = await h.call(success.body.artifact_url, undefined, { method: 'OPTIONS', token: '' });
    assert.strictEqual(artifactPreflight.status, 204); assert.ok(artifactPreflight.headers['access-control-allow-methods'].split(',').map(value => value.trim()).includes('GET'));
    assert.strictEqual(artifactPreflight.headers['access-control-allow-origin'], 'https://images.example');
    assert.strictEqual((await h.call(success.body.artifact_url, undefined, { method: 'OPTIONS', token: '', origin: 'https://unpaired.example' })).status, 403);
    assert.strictEqual(h.jobManager.artifactByRequestId('complete', 'https://images.example'), null, 'Legacy origin-only artifact getter must not expose token-bound bytes.');
    assert.strictEqual((await h.call(success.body.artifact_url, undefined, { method: 'GET', token: 'other' })).status, 404);
    assert.strictEqual((await h.call(success.body.artifact_url, undefined, { method: 'GET', token: 'foreign', origin: 'https://other.example' })).status, 404);
    assert.strictEqual((await h.signed('complete')).status, 200); assert.strictEqual(runs, 1, 'Replay returns the original result.');
    assert.strictEqual((await h.signed('complete', { ...payload(2), source_asset_uuid: 'changed' })).status, 409);
    const blocker = deferred(), blocked = h.jobManager.enqueue({ type: 'render', provider: 'other-sandbox', resource: 'gpu' }, async () => { await blocker.promise; return { success: true, termination_confirmed: true }; });
    const queued = h.signed('queued');
    for (let n = 0; n < 100 && !h.jobManager.queue.length; n++) await delay(2);
    assert.strictEqual(runs, 1);
    const cpu = await h.jobManager.run({ type: 'chat', provider: 'api' }, async () => ({ success: true })); assert.ok(cpu.success);
    assert.strictEqual((await h.call('/v1/relay/jobs/upscale/cancel', { request_id: 'queued' }, { token: 'other' })).status, 404);
    assert.strictEqual((await h.call('/v1/relay/jobs/upscale/cancel', { request_id: 'queued' })).status, 200);
    assert.strictEqual((await queued).status, 409); assert.strictEqual(runs, 1);
    blocker.resolve(); await blocked.promise;
    cleanup = deferred();
    const active = h.signed('active'); for (let n = 0; n < 100 && runs === 1; n++) await delay(2);
    assert.strictEqual(runs, 2);
    assert.strictEqual((await h.call('/v1/relay/jobs/upscale/cancel', { request_id: 'active' }, { token: 'other' })).status, 404);
    assert.strictEqual((await h.call('/v1/relay/jobs/upscale/cancel', { request_id: 'active' })).status, 200);
    let nextStarted = false;
    const next = h.jobManager.enqueue({ type: 'render', provider: 'next-sandbox', resource: 'gpu' }, async () => { nextStarted = true; return { success: true, termination_confirmed: true }; });
    await delay(30); assert.strictEqual(nextStarted, false, 'Cancellation never releases shared GPU before cleanup.');
    cleanup.resolve(); cleanup = null; assert.strictEqual((await active).status, 409); await next.promise; assert.strictEqual(nextStarted, true);
    assert.strictEqual((await h.call('/v1/relay/jobs/active/artifact', undefined, { method: 'GET' })).status, 404);
    const legacyJob = h.jobManager.enqueue({ requestId: 'legacy-host', type: 'upscale', provider: 'local-upscale', origin: 'https://images.example', resource: 'gpu' }, async session => {
      if (!session.signal.aborted) await new Promise(resolve => session.signal.addEventListener('abort', resolve, { once: true }));
      return { success: false, termination_confirmed: true };
    });
    assert.strictEqual((await h.call('/v1/relay/jobs/upscale/cancel', { request_id: 'legacy-host' }, { token: 'foreign', origin: 'https://other.example' })).status, 404);
    assert.strictEqual((await h.call('/v1/relay/jobs/upscale/cancel', { request_id: 'legacy-host' })).status, 200, 'Legacy host jobs retain cancellation during gradual migration.');
    await legacyJob.promise;
    assert.strictEqual(h.fallthrough, 6, 'Only the six explicitly unmigrated models reach legacy; migrated requests cannot fall back.');
  } finally { cleanup?.resolve(); await h.close(); }
  const disabled = await harness(sandbox, { config: {} }); try { assert.strictEqual((await disabled.signed('default')).status, 418); } finally { await disabled.close(); }
  const unready = await harness(sandbox, { config: { ...config, enabled: false } }); try { assert.strictEqual((await unready.signed('gated')).status, 503); assert.strictEqual(unready.fallthrough, 0); } finally { await unready.close(); }
  const candidate = await harness(sandbox, { config: { ...config, imageId: CANDIDATE_IMAGE_ID, validationEvidence: { ...config.validationEvidence,
    image_id: CANDIDATE_IMAGE_ID, worker_sha256: CANDIDATE_WORKER_SHA256 } } });
  try {
    assert.strictEqual(candidate.routes.availability().operational, false);
    assert.strictEqual((await candidate.signed('unapproved-candidate')).status, 503);
    assert.strictEqual(candidate.fallthrough, 0, 'Candidate evidence cannot replace the serving pin or route a migrated model to the host.');
  } finally { await candidate.close(); }
  const localUpscale = require('../src/local-upscale'), originalSettings = localUpscale.settings;
  let acknowledgement;
  localUpscale.settings = () => ({ model_records: { [APISR_MODEL]: { restricted_use_acknowledgement: acknowledgement } } });
  const apisr = await harness(sandbox, { config: { ...config, enforceSandbox: false, candidateImageId: CANDIDATE_IMAGE_ID,
    candidateEvidence: { image_id: CANDIDATE_IMAGE_ID, worker_sha256: CANDIDATE_WORKER_SHA256 },
    migrations: { [APISR_MODEL]: { enabled: true, cuda_verified: true, integrity_verified: true } } } });
  try {
    const request = { ...payload(2), model: APISR_MODEL }, initialRuns = runs;
    const denied = await apisr.signed('apisr-no-consent', request);
    assert.strictEqual(denied.status, 403);
    assert.strictEqual(denied.body.code, 'local_upscale_restriction_acknowledgement_required');
    assert.strictEqual(runs, initialRuns); assert.strictEqual(apisr.fallthrough, 0);
    acknowledgement = { ...createRestrictedUseAcknowledgement(APISR_MODEL, true), restrictions_version: 'old' };
    assert.strictEqual((await apisr.signed('apisr-old-consent', request)).status, 403);
    acknowledgement = createRestrictedUseAcknowledgement(APISR_MODEL, true);
    assert.strictEqual((await apisr.signed('apisr-consented', request)).status, 200);
    assert.strictEqual(runs, initialRuns + 1); assert.strictEqual(apisr.fallthrough, 0);
  } finally { localUpscale.settings = originalSettings; await apisr.close(); }
  let videoClaims = 0;
  const precedingRoutes = { async handle(req, res, url) {
    if (req.method !== 'POST' || url.pathname !== '/v1/relay/jobs/upscale' || req.headers.prefer !== 'respond-async' || req.headers['content-type'] !== 'application/json') return false;
    videoClaims++; res.writeHead(202, { 'Content-Type': 'application/json', 'Preference-Applied': 'respond-async' }); res.end('{"success":true,"video_route":true}'); return true;
  } };
  const ordered = await harness(sandbox, { precedingRoutes });
  try {
    const preferred = await ordered.call('/v1/relay/jobs/upscale', { request_id: 'video-owned', payload: {} }, { headers: { Prefer: 'respond-async' } }); assert.strictEqual(preferred.status, 202); assert.strictEqual(preferred.body.video_route, true); assert.strictEqual(videoClaims, 1);
    for (const mime of ['image/png', 'image/jpeg', 'image/webp']) {
      const legacyImage = await ordered.signed('image-prefer-' + mime.slice(6), { ...payload(2), source_mime_type: mime }, { headers: { Prefer: 'respond-async' } });
      assert.strictEqual(legacyImage.status, 200, 'Legacy image clients with Prefer must still use enforced image sandbox.');
    }
    assert.strictEqual(videoClaims, 1); assert.strictEqual(ordered.fallthrough, 0);
  }
  finally { await ordered.close(); }
  const uploadEntered = deferred();
  const quarantined = await harness(sandbox, { getDefaultModel: () => { uploadEntered.resolve(); return 'model-relay:local-upscale:realesrgan-x2plus'; } });
  let foreignQueued;
  try {
    const releaseForeign = deferred();
    const foreign = quarantined.jobManager.enqueue({ type: 'render', provider: 'foreign-sandbox', resource: 'gpu' }, async () => { await releaseForeign.promise; return { success: false, termination_confirmed: false }; });
    let foreignStarted = false;
    foreignQueued = quarantined.jobManager.enqueue({ type: 'render', provider: 'unrelated-sandbox', resource: 'gpu' }, async () => { foreignStarted = true; return { success: true, termination_confirmed: true }; });
    const { source_bytes, source_mime_type, model, ...metadata } = payload(2);
    let slowRequest;
    const slowResponse = new Promise((resolve, reject) => {
      slowRequest = http.request({ host: '127.0.0.1', port: quarantined.port, path: '/v1/relay/jobs/upscale', method: 'POST', headers: {
        Origin: 'https://images.example', 'X-Alorbach-Bridge-Token': 'owner', 'Content-Type': source_mime_type, 'Content-Length': source_bytes.length,
        'X-Alorbach-Request-Id': 'quarantine-race', 'X-Alorbach-Job-Token': 'job-token', 'X-Alorbach-Request-Hash': 'request-hash',
        'X-Alorbach-Upscale-Payload': Buffer.from(JSON.stringify(metadata)).toString('base64url'),
      } }, res => { res.resume(); res.once('end', () => resolve(res.statusCode)); }); slowRequest.on('error', reject); slowRequest.write(source_bytes.subarray(0, 1));
    });
    await uploadEntered.promise;
    assert.strictEqual(quarantined.routes.availability().operational, true, 'An ordinary busy GPU remains queueable.');
    releaseForeign.resolve(); const held = await foreign.promise;
    assert.strictEqual(held.quarantined, true);
    assert.strictEqual(quarantined.routes.availability().shared_gpu_quarantined, true);
    assert.strictEqual(quarantined.routes.availability().operational, false);
    const beforeRuns = runs;
    assert.strictEqual((await quarantined.signed('quarantine-existing')).status, 503, 'A pre-existing foreign GPU quarantine rejects new sync requests.');
    slowRequest.end(source_bytes.subarray(1)); assert.strictEqual(await slowResponse, 503, 'Quarantine during upload is checked again immediately before enqueue.');
    assert.strictEqual(runs, beforeRuns);
    assert.deepStrictEqual(quarantined.jobManager.queue.map(job => job.id), [foreignQueued.id], 'Foreign GPU queue is preserved; neither image request gets enqueued.');
    assert.strictEqual(foreignStarted, false);
    assert.strictEqual(quarantined.jobManager.running.get(foreign.id).quarantined, true, 'Adapter must not release a foreign quarantined reservation.');
    const independentCpu = await quarantined.jobManager.run({ type: 'chat', provider: 'api' }, async () => ({ success: true })); assert.strictEqual(independentCpu.success, true, 'CPU/API work remains runnable during GPU quarantine.');
  } finally { if (foreignQueued) quarantined.jobManager.cancel(foreignQueued.id); await quarantined.close(); }
  for (const duringShutdown of [false, true]) {
    const entered = deferred(), release = deferred(); let workerAborted = false;
    const uncertainSandbox = { availability: () => ({ execution_configured: true }), async run(request, session) {
      entered.resolve();
      session.signal.addEventListener('abort', () => { workerAborted = true; }, { once: true });
      if (duringShutdown) await release.promise;
      return { success: false, termination_confirmed: false };
    } };
    const ownQuarantine = await harness(uncertainSandbox);
    let queued;
    try {
      const pending = ownQuarantine.signed('own-uncertain'); await entered.promise;
      if (!duringShutdown) assert.strictEqual((await pending).status, 503);
      let closeState = 'pending';
      const closing = ownQuarantine.routes.close();
      const tracked = closing.then(() => { closeState = 'resolved'; }, () => { closeState = 'rejected'; });
      if (duringShutdown) { await delay(5); assert.strictEqual(closeState, 'pending', 'Shutdown must await the active worker outcome.'); assert.strictEqual(workerAborted, true); release.resolve(); assert.strictEqual((await pending).status, 503); }
      await assert.rejects(closing, error => error.code === 'IMAGE_UPSCALE_SHUTDOWN_UNCONFIRMED' && error.termination_confirmed === false);
      await tracked; assert.strictEqual(closeState, 'rejected');
      assert.strictEqual(ownQuarantine.routes.close(), closing, 'Repeated close must keep the same failed shutdown outcome.');
      assert.strictEqual(ownQuarantine.routes.availability().quarantined_jobs, 1, 'Adapter must retain its own quarantined job record after failed close.');
      const reservation = [...ownQuarantine.jobManager.running.values()].find(job => job.requestId === 'own-uncertain');
      assert.strictEqual(reservation.quarantined, true, 'Failed close must preserve the manager GPU reservation.');
      let nextGpuStarted = false;
      queued = ownQuarantine.jobManager.enqueue({ type: 'render', resource: 'gpu', provider: 'foreign-after-close' }, async () => { nextGpuStarted = true; return { success: true, termination_confirmed: true }; });
      await delay(5); assert.strictEqual(nextGpuStarted, false);
      assert.strictEqual((await ownQuarantine.jobManager.run({ type: 'chat', provider: 'api' }, async () => ({ success: true }))).success, true);
      assert.strictEqual((await ownQuarantine.call('/v1/relay/jobs/own-uncertain/artifact', undefined, { method: 'GET' })).status, 404);
      assert.strictEqual(ownQuarantine.fallthrough, 0, 'Retained quarantine must not lose ownership of its artifact route.');
      assert.strictEqual(ownQuarantine.routes.availability().quarantined_jobs, 1, 'Request pruning must never expire an uncertain job.');
    } finally {
      release.resolve(); if (queued) ownQuarantine.jobManager.cancel(queued.id);
      await assert.rejects(ownQuarantine.close(), error => error.code === 'IMAGE_UPSCALE_SHUTDOWN_UNCONFIRMED');
    }
  }
  console.log('Image synchronous HTTP owner/auth, signed-style response, GPU lane ordering, cancellation and gates passed.');
}
if (require.main === module) tests().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { harness, config };

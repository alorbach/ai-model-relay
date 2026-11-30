'use strict';
const assert = require('assert');
const http = require('http');
const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const { once } = require('events');
const { createUpscaleRoutes, upscaleConfigFromEnv, UPSCALE_PREFIX: prefix } = require('../src/upscale-coordinator-routes');
const { createRenderUploadRoutes } = require('../src/render-upload-routes');
const { JobManager } = require('../src/job-manager');
const { RenderStorageBudget } = require('../src/render-storage-budget');
const { RenderArtifactStore } = require('../src/render-artifact-store');
const crypto = require('crypto');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const origin = 'https://upscale.example', imageId = require('../src/upscale-video-sandbox').EXPERIMENT_IMAGE;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
  assert.equal(upscaleConfigFromEnv({}).enabled, false);
  assert.deepEqual(upscaleConfigFromEnv({}).validationEvidence, { image_id: '', cuda_upscale_verified: false, independent_video_verifier_verified: false, cancellation_removal_verified: false, hostile_input_limits_verified: false });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'upscale-coordinator-'));
  const security = { normalizeOrigin: value => value, getPairing: () => true,
    validateBridgeToken: (value, token) => value === origin && ['owner', 'other'].includes(token) };
  const requirePairing = (req, res) => {
    if (security.validateBridgeToken(req.headers.origin, req.headers['x-alorbach-bridge-token'])) return req.headers.origin;
    res.writeHead(403); res.end('{}'); return null;
  };
  const jobManager = new JobManager();
  const storageBudget = new RenderStorageBudget({ maxTotalBytes: 2 * 1024 ** 3 });
  const uploads = createRenderUploadRoutes({ config: { enabled: true, root: path.join(root, 'uploads'), privateRootConfirmed: true }, security, requirePairing, storageBudget });
  const artifactBytes = Buffer.alloc(512 * 1024, 23);
  let starts = 0, verifiedBytes = 0, rejectVideo = false, uncertain = false, releaseVerify;
  const sandbox = { availability: () => ({ execution_configured: true }), async runStream(settings, session, input, output) {
    starts++; let size = 0; for await (const chunk of input) size += chunk.length;
    assert.equal(size, 128 * 1024);
    for (let offset = 0; offset < artifactBytes.length; offset += 8192) if (!output.write(artifactBytes.subarray(offset, offset + 8192))) await once(output, 'drain');
    return { success: true, size_bytes: artifactBytes.length, termination_confirmed: true };
  } };
  const verifier = { availability: () => ({ content_verification_available: true }), async verifyVideo(settings, source, input, signal, sourceBytes) {
    let originalBytes = 0; for await (const chunk of source) originalBytes += chunk.length; assert.equal(originalBytes, sourceBytes);
    verifiedBytes = 0; const digest = crypto.createHash('sha256');
    try { for await (const chunk of input) { verifiedBytes += chunk.length; digest.update(chunk); } }
    catch { return { success: false, termination_confirmed: true }; }
    assert.equal(digest.digest('hex'), sha(artifactBytes));
    if (releaseVerify) {
      let onAbort;
      try { await Promise.race([releaseVerify, new Promise(resolve => {
        onAbort = resolve; signal.addEventListener('abort', onAbort, { once: true }); if (signal.aborted) resolve();
      })]); } finally { signal.removeEventListener('abort', onAbort); }
    }
    if (signal.aborted) return { success: false, termination_confirmed: true };
    return { success: !rejectVideo, content_verified: !rejectVideo, termination_confirmed: !uncertain };
  } };
  const config = { enabled: true, imageId, artifactRoot: path.join(root, 'artifacts'), artifactPrivateRootConfirmed: true };
  let retention = 7200000;
  const dependencies = { config, jobManager, security, requirePairing, uploads: uploads.blenderUploads, sandbox, verifier, getStorageSettings: () => ({ retention_ms: retention }) };
  const routes = createUpscaleRoutes({ ...dependencies, storageBudget });
  let thirdStorePromise;
  const thirdStore = () => thirdStorePromise ||= RenderArtifactStore.open({ root: path.join(root, 'blender-artifacts'), privateRootConfirmed: true, storageBudget });
  storageBudget.initializeWith(() => Promise.all([uploads.initializeStorage(), routes.initializeStorage(), thirdStore()]));
  const server = http.createServer(async (req, res) => {
    try { const url = new URL(req.url, 'http://localhost'); if (await uploads.handle(req, res, url)) return; if (await routes.handle(req, res, url)) return; res.writeHead(404); res.end('{}'); }
    catch (error) { res.destroy(error); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  function call(target, body, method = 'POST', token = 'owner', headers = {}) {
    const bytes = Buffer.isBuffer(body) ? body : body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: target, method,
        headers: { Origin: origin, 'X-Alorbach-Bridge-Token': token, 'Content-Type': 'application/json', 'Content-Length': bytes.length, ...headers } }, res => {
        const parts = []; res.on('data', chunk => parts.push(chunk)); res.on('error', reject);
        res.on('end', () => { const data = Buffer.concat(parts); resolve({ status: res.statusCode, headers: res.headers, body: res.headers['content-type'] === 'video/x-matroska' ? data : JSON.parse(data.toString() || '{}') }); });
      }); req.on('error', reject); req.end(bytes);
    });
  }
  async function upload() {
    const bytes = Buffer.alloc(128 * 1024, 17);
    const created = await call('/v1/relay/render/uploads', { total_bytes: bytes.length, chunk_bytes: bytes.length, sha256: sha(bytes) });
    assert.equal(created.status, 201);
    const url = '/v1/relay/render/uploads/' + created.body.upload.id;
    assert.equal((await call(url + '/chunks/0', bytes, 'PUT', 'owner', { 'Content-Type': 'application/octet-stream', 'X-Upload-SHA256': sha(bytes) })).status, 200);
    assert.equal((await call(url + '/complete')).status, 200);
    return created.body.upload.id;
  }
  async function terminal(url) {
    for (let n = 0; n < 200; n++) { const job = (await call(url, undefined, 'GET')).body.job; if (['failed', 'completed', 'cancelled', 'quarantined'].includes(job?.status)) return job; await delay(5); }
    throw new Error('Job did not finish');
  }
  try {
    const id = await upload(), payload = { upload_id: id, source_mime_type: 'video/x-matroska', scale: 2 };
    const body = { request_id: 'first', payload };
    assert.equal((await call('/v1/relay/jobs/upscale', body)).status, 404, 'No preference leaves the synchronous image route untouched');
    assert.equal((await call(prefix, body)).status, 503, 'Missing real image evidence fails closed');
    config.validationEvidence = { image_id: 'sha256:' + 'b'.repeat(64), cuda_upscale_verified: true, independent_video_verifier_verified: true, cancellation_removal_verified: true, hostile_input_limits_verified: true };
    assert.equal((await call(prefix, body)).status, 503, 'Evidence cannot authorize a different image');
    config.validationEvidence.image_id = imageId;
    assert.equal(routes.availability().operational, true);
    assert.equal(createUpscaleRoutes(dependencies).availability().operational, false, 'Missing shared ledger fails closed');
    assert.equal(createUpscaleRoutes({ ...dependencies, storageBudget: new RenderStorageBudget() }).availability().operational, false, 'Missing recovery initializer fails closed');
    retention = undefined;
    assert.equal((await call(prefix, body)).status, 503, 'Missing shared retention fails closed');
    retention = 1;
    assert.equal((await call(prefix, body)).status, 503, 'Invalid shared retention fails closed');
    retention = 7200000;
    const otherStore = await thirdStore();
    const otherJobId = crypto.randomUUID();
    const otherReservation = await otherStore.reserve({ owner: 'other-owner', jobId: otherJobId, inputs: [{ sizeBytes: 1, sha256: sha(Buffer.from('x')) }], maxOutputBytes: 2 * 1024 ** 3 - 4 * 1024 ** 2 });
    const quota = await call(prefix, { ...body, request_id: 'shared-quota' });
    assert.equal(quota.status, 202);
    const quotaJob = await terminal(quota.body.job.status_url);
    assert.equal(quotaJob.code, 'upscale_artifact_quota'); assert.equal(starts, 0, 'Other artifact root charges prevent Encode execution');
    await otherStore.remove({ id: otherReservation.id, owner: 'other-owner', jobId: otherJobId });
    assert.equal((await call(prefix + '?token=secret', body)).status, 400);
    assert.equal((await call(prefix, body, 'POST', 'invalid')).status, 403);
    assert.equal((await call(prefix, body, 'POST', 'other')).status, 404, 'Upload owner is checked before admission');
    let unblock;
    releaseVerify = new Promise(resolve => { unblock = resolve; });
    const accepted = await call(prefix, body); assert.equal(accepted.status, 202);
    assert.equal(accepted.body.retention_ms, 7200000);
    retention = 3600000;
    const url = accepted.body.job.status_url;
    assert.equal(accepted.headers.location, url);
    const preferred = await call('/v1/relay/jobs/upscale', body, 'POST', 'owner', { Prefer: 'respond-async' });
    assert.equal(preferred.status, 202); assert.equal(preferred.body.job.id, accepted.body.job.id);
    assert.equal(preferred.headers['preference-applied'], 'respond-async'); assert.equal(preferred.headers.location, url);
    const replays = await Promise.all([call(prefix, body), call(prefix, body)]);
    assert.ok(replays.every(result => result.body.job.id === accepted.body.job.id));
    assert.equal((await call(prefix, { ...body, payload: { ...payload, scale: 4 } })).status, 409);
    assert.equal((await call(url, undefined, 'GET', 'other')).status, 404);
    assert.equal((await call(url, undefined, 'DELETE', 'other')).status, 404);
    while (verifiedBytes !== artifactBytes.length) await delay(5);
    assert.equal((await call(url + '/artifacts/result', undefined, 'GET')).status, 404, 'No artifact before verifier completes');
    assert.equal((await call('/v1/relay/render/uploads/' + id, undefined, 'DELETE')).status, 409);
    unblock(); releaseVerify = null;
    const completed = await terminal(url); assert.equal(completed.status, 'completed');
    assert.equal((await call(url, undefined, 'GET')).body.retention_ms, 7200000, 'Admitted job keeps retention snapshot');
    assert.equal(completed.artifacts[0].sha256, sha(artifactBytes));
    assert.deepEqual((await call(completed.artifacts[0].url, undefined, 'GET')).body, artifactBytes);
    assert.equal(starts, 1, 'Idempotent retries execute once');
    let releaseBlocker;
    const blocker = jobManager.run({ provider: 'local-image', type: 'images' }, () => new Promise(resolve => { releaseBlocker = resolve; }));
    await delay(5);
    for (const legacy of [false, true]) {
      const queued = await call(prefix, { request_id: 'queued-' + legacy, payload });
      assert.equal(queued.status, 202);
      const cancelled = legacy ? await call(prefix + '/cancel', { request_id: 'queued-' + legacy }) : await call(queued.body.job.status_url, undefined, 'DELETE');
      assert.equal(cancelled.body.job.status, 'cancelled');
    }
    releaseBlocker({ success: true }); await blocker;
    assert.equal(starts, 1, 'Queued cancellation never starts the encoder');
    verifiedBytes = 0;
    releaseVerify = new Promise(() => {});
    const running = await call(prefix, { request_id: 'running-cancel', payload });
    while (verifiedBytes !== artifactBytes.length) await delay(5);
    assert.equal((await call(running.body.job.cancel_url)).body.cancel_requested, true);
    const stopped = await terminal(running.body.job.status_url);
    assert.equal(stopped.status, 'cancelled'); assert.deepEqual(stopped.artifacts, []);
    assert.equal(stopped.termination_confirmed, true);
    releaseVerify = null;
    rejectVideo = true;
    const forged = await call(prefix, { request_id: 'invalid-video', payload });
    const rejected = await terminal(forged.body.job.status_url);
    assert.equal(rejected.status, 'failed'); assert.deepEqual(rejected.artifacts, []);
    rejectVideo = false; uncertain = true;
    const quarantined = await call(prefix, { request_id: 'uncertain-verifier', payload });
    const quarantinedJob = await terminal(quarantined.body.job.status_url);
    assert.equal(quarantinedJob.status, 'quarantined'); assert.deepEqual(quarantinedJob.artifacts, []);
    assert.equal(jobManager.running.size, 1, 'Uncertain verifier retains the GPU lane');
    assert.equal((await call('/v1/relay/render/uploads/' + id, undefined, 'DELETE')).status, 409, 'Uncertain worker preserves the upload pin');
    await assert.rejects(routes.close(), /unconfirmed/);
    console.log('upscale coordinator route tests passed');
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    // Quarantined test marker is intentionally left until the owning root is
    // removed here, after both injected test workers have returned.
    await uploads.close(); if (thirdStorePromise) await (await thirdStorePromise).close(); await fs.rm(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

'use strict';
const assert = require('assert');
const http = require('http');
const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { createAsrRoutes, ASR_PREFIX: prefix, normalizeTranscript, validateAsrPayload } = require('../src/asr-coordinator-routes');
const { createRenderUploadRoutes } = require('../src/render-upload-routes');
const { JobManager } = require('../src/job-manager');
const { RenderStorageBudget } = require('../src/render-storage-budget');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const origin = 'https://asr.example', imageId = 'sha256:' + 'a'.repeat(64);
const transcript = { text: 'Hello world', language: 'en', duration: 2,
  words: [{ word: 'Hello', start: 0, end: 0.5 }, { word: 'world', start: 0.6, end: 1 }],
  segments: [{ text: 'Hello world', start: 0, end: 1 }] };

(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'asr-coordinator-'));
  const security = { normalizeOrigin: value => value, getPairing: () => true,
    validateBridgeToken: (value, token) => value === origin && ['owner', 'other'].includes(token) };
  const requirePairing = (req, res) => {
    if (security.validateBridgeToken(req.headers.origin, req.headers['x-alorbach-bridge-token'])) return origin;
    res.writeHead(403); res.end('{}'); return null;
  };
  const storageBudget = new RenderStorageBudget({ maxTotalBytes: 64 * 1024 ** 2 });
  const jobManager = new JobManager();
  const uploads = createRenderUploadRoutes({ config: { enabled: true, root: path.join(root, 'uploads'), privateRootConfirmed: true }, security, requirePairing, storageBudget });
  let starts = 0, pending, release, workerFailure, uncertain = false, invalid = false;
  const sandbox = { availability: () => ({ configured: true }), async run(settings, session, input) {
    starts++;
    if (workerFailure) return { success: false, code: workerFailure, termination_confirmed: true };
    let count = 0; for await (const chunk of input) count += chunk.length;
    assert.equal(count, 128); assert.equal(settings.language, null);
    if (pending) {
      await Promise.race([pending, new Promise(resolve => { session.signal.addEventListener('abort', resolve, { once: true }); if (session.signal.aborted) resolve(); })]);
    }
    return { success: true, ...transcript, termination_confirmed: !uncertain,
      ...(invalid ? { words: [] } : {}) };
  } };
  const config = { enabled: true, imageId, artifactRoot: path.join(root, 'artifacts'), artifactPrivateRootConfirmed: true };
  const dependencies = { config, jobManager, security, requirePairing, uploads: uploads.blenderUploads, sandbox, storageBudget };
  const routes = createAsrRoutes(dependencies);
  storageBudget.initializeWith(() => Promise.all([uploads.initializeStorage(), routes.initializeStorage()]));
  const artifactStore = await routes.initializeStorage();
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
        res.on('end', () => { const data = Buffer.concat(parts); resolve({ status: res.statusCode, bytes: data, body: res.headers['content-type']?.startsWith('application/json') ? JSON.parse(data.toString() || '{}') : data.toString() }); });
      }); req.on('error', reject); req.end(bytes);
    });
  }
  async function terminal(url) {
    for (let n = 0; n < 300; n++) { const job = (await call(url, undefined, 'GET')).body.job; if (['failed', 'completed', 'cancelled', 'quarantined'].includes(job?.status)) return job; await delay(5); }
    throw new Error('Job did not finish');
  }
  try {
    const bytes = Buffer.alloc(128, 17);
    const created = await call('/v1/relay/render/uploads', { total_bytes: bytes.length, chunk_bytes: bytes.length, sha256: sha(bytes) });
    assert.equal(created.status, 201);
    const uploadUrl = '/v1/relay/render/uploads/' + created.body.upload.id;
    assert.equal((await call(uploadUrl + '/chunks/0', bytes, 'PUT', 'owner', { 'Content-Type': 'application/octet-stream', 'X-Upload-SHA256': sha(bytes) })).status, 200);
    assert.equal((await call(uploadUrl + '/complete')).status, 200);
    const payload = { upload_id: created.body.upload.id, source_mime_type: 'audio/wav' };
    const body = { request_id: 'first', payload };
    assert.equal(validateAsrPayload({ ...payload, device: 'cpu' }), null);
    assert.equal(validateAsrPayload({ ...payload, source_mime_type: 'audio/mpeg' }), null);
    assert.throws(() => normalizeTranscript({ ...transcript, words: [] }));
    assert.equal((await call(prefix, body)).status, 503, 'Configuration cannot fabricate real image evidence');
    config.validationEvidence = { image_id: imageId, cuda_asr_verified: true, word_timestamps_verified: true, cancellation_removal_verified: true };
    assert.equal(createAsrRoutes({ ...dependencies, storageBudget: undefined }).availability().operational, false);
    assert.equal((await call(prefix, body, 'POST', 'other')).status, 404);
    assert.equal((await call(prefix + '?token=secret', body)).status, 400);
    pending = new Promise(resolve => { release = resolve; });
    const accepted = await call(prefix, body); assert.equal(accepted.status, 202);
    const url = accepted.body.job.status_url;
    assert.equal((await call(prefix, body)).body.job.id, accepted.body.job.id);
    assert.equal((await call(prefix, { ...body, payload: { ...payload, language: 'de' } })).status, 409);
    assert.equal((await call(url, undefined, 'GET', 'other')).status, 404);
    assert.equal((await call(url, undefined, 'DELETE', 'other')).status, 404);
    while (!starts) await delay(5);
    assert.equal((await call(url + '/artifacts/json', undefined, 'GET')).status, 404);
    assert.equal((await call(uploadUrl, undefined, 'DELETE')).status, 409);
    release(); pending = null;
    const completed = await terminal(url); assert.equal(completed.status, 'completed');
    assert.equal(completed.artifacts.length, 2); assert.equal(starts, 1);
    const json = await call(completed.artifacts[0].url, undefined, 'GET');
    const srt = await call(completed.artifacts[1].url, undefined, 'GET');
    assert.deepEqual(json.body.words, transcript.words); assert.equal(json.body.srt, srt.body);
    assert.ok(srt.body.includes('00:00:00,600 --> 00:00:01,000\nworld'));
    assert.equal(sha(json.bytes), completed.artifacts[0].sha256);
    assert.equal(sha(srt.bytes), completed.artifacts[1].sha256);
    assert.equal((await call(completed.artifacts[0].url, undefined, 'GET', 'other')).status, 404);
    let unblock;
    const blocker = jobManager.run({ provider: 'local-image', type: 'images' }, () => new Promise(resolve => { unblock = resolve; }));
    await delay(5);
    const queued = await call(prefix, { request_id: 'queued', payload });
    assert.equal((await call(queued.body.job.status_url, undefined, 'DELETE')).body.job.status, 'cancelled');
    unblock({ success: true }); await blocker; assert.equal(starts, 1);
    pending = new Promise(() => {});
    const running = await call(prefix, { request_id: 'cancel', payload });
    while (starts < 2) await delay(5);
    assert.equal((await call(running.body.job.status_url, undefined, 'DELETE')).body.cancel_requested, true);
    const cancelled = await terminal(running.body.job.status_url);
    assert.equal(cancelled.status, 'cancelled'); assert.deepEqual(cancelled.artifacts, []);
    pending = null; invalid = true;
    const bad = await call(prefix, { request_id: 'bad', payload });
    const badJob = await terminal(bad.body.job.status_url);
    assert.equal(badJob.status, 'failed');
    assert.equal(badJob.code, 'asr_artifact_invalid');
    assert.deepEqual(badJob.artifacts, []);
    invalid = false;
    for (const [code, publicCode] of [
      ['asr_timeout', 'asr_timeout'],
      ['asr_output_limit', 'asr_output_limit'],
      ['asr_unrecognized_worker_code', 'asr_sandbox_failed'],
      ['private daemon diagnostics', 'asr_sandbox_failed'],
    ]) {
      workerFailure = code;
      const request = await call(prefix, { request_id: `worker-failure-${starts}`, payload });
      assert.equal(request.status, 202);
      const job = await terminal(request.body.job.status_url);
      assert.equal(job.status, 'failed');
      assert.equal(job.code, publicCode);
      assert.equal(job.termination_confirmed, true);
      assert.deepEqual(job.artifacts, []);
    }
    workerFailure = null; uncertain = true;
    const uncertainJob = await call(prefix, { request_id: 'uncertain', payload });
    const quarantined = await terminal(uncertainJob.body.job.status_url);
    assert.equal(quarantined.status, 'quarantined'); assert.deepEqual(quarantined.artifacts, []);
    assert.equal(jobManager.running.size, 1, 'Unconfirmed termination retains GPU lane');
    assert.equal((await call(uploadUrl, undefined, 'DELETE')).status, 409);
    await assert.rejects(routes.close(), /unconfirmed/);
    assert.ok(artifactStore.lock.fd >= 0, 'Quarantine retains the store lock until supervised recovery');
    console.log('ASR coordinator route tests passed');
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await routes.close().catch(error => { if (!/unconfirmed/.test(error.message)) throw error; });
    await uploads.close();
    // The test worker has returned; release the fixture's lock without
    // changing the quarantined workspace before deleting the test root.
    await artifactStore.lock.close();
    await fs.rm(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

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
const { OPERATOR_VIDEO_PREFIX: operatorPrefix, OPERATOR_VIDEO_HEADER, OPERATOR_VIDEO_TOKEN_HASH_ENV,
  VIDEO_ACCEPTANCE_FIXTURES, operatorVideoTokenMatches } = require('../src/upscale-video-operator-acceptance');
const { runAcceptance } = require('../scripts/upscale-video-http-acceptance');
const crypto = require('crypto');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const origin = 'https://upscale.example', imageId = require('../src/upscale-video-sandbox').EXPERIMENT_IMAGE;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
  assert.equal(upscaleConfigFromEnv({}).enabled, false);
  assert.equal(upscaleConfigFromEnv({}).operatorVideoTokenHash, undefined);
  const operatorToken = crypto.randomBytes(32).toString('hex');
  const operatorHeaders = { [OPERATOR_VIDEO_HEADER]: operatorToken };
  const operatorTokenHash = sha(operatorToken);
  assert.equal(upscaleConfigFromEnv({ [OPERATOR_VIDEO_TOKEN_HASH_ENV]: operatorTokenHash }).operatorVideoTokenHash, operatorTokenHash);
  assert.equal(operatorVideoTokenMatches({ headers: { ...operatorHeaders, 'x-forwarded-for': '127.0.0.1' }, socket: { remoteAddress: '192.0.2.1' } }, operatorTokenHash), false);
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
  let allowedSourceHash;
  const sandbox = { availability: () => ({ execution_configured: true }), async runStream(settings, session, input, output) {
    starts++;
    const source = [];
    for await (const chunk of input) source.push(chunk);
    const bytes = Buffer.concat(source);
    if (allowedSourceHash) assert.ok(allowedSourceHash.has(sha(bytes)));
    else assert.equal(bytes.length, 128 * 1024);
    for (let offset = 0; offset < artifactBytes.length; offset += 8192) if (!output.write(artifactBytes.subarray(offset, offset + 8192))) await once(output, 'drain');
    return { success: true, size_bytes: artifactBytes.length, termination_confirmed: true };
  } };
  const verifier = { availability: () => ({ content_verification_available: true }), async verifyVideo(settings, source, input, signal, sourceBytes) {
    const original = [];
    for await (const chunk of source) original.push(chunk);
    const originalBytes = Buffer.concat(original);
    assert.equal(originalBytes.length, sourceBytes);
    if (allowedSourceHash) assert.ok(allowedSourceHash.has(sha(originalBytes)));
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
  const config = { enabled: true, imageId, artifactRoot: path.join(root, 'artifacts'), artifactPrivateRootConfirmed: true, operatorVideoTokenHash: operatorTokenHash };
  let retention = 7200000;
  const dependencies = { config, jobManager, security, requirePairing, uploads: uploads.blenderUploads, sandbox, verifier, getStorageSettings: () => ({ retention_ms: retention }) };
  const routes = createUpscaleRoutes({ ...dependencies, storageBudget });
  let thirdStorePromise;
  const thirdStore = () => thirdStorePromise ||= RenderArtifactStore.open({ root: path.join(root, 'blender-artifacts'), privateRootConfirmed: true, storageBudget });
  storageBudget.initializeWith(() => Promise.all([uploads.initializeStorage(), routes.initializeStorage(), thirdStore()]));
  const artifactStore = await routes.initializeStorage();
  let repliesToDrop = 0;
  const droppedAdmissions = [];
  const server = http.createServer(async (req, res) => {
    if (repliesToDrop && req.method === 'POST' && req.url === operatorPrefix) {
      const end = res.end;
      res.end = function (body, ...args) {
        if (this.statusCode !== 202 || !repliesToDrop) return end.call(this, body, ...args);
        repliesToDrop--;
        droppedAdmissions.push(JSON.parse(body));
        return this.destroy();
      };
    }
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
  async function upload(bytes = Buffer.alloc(128 * 1024, 17)) {
    const created = await call('/v1/relay/render/uploads', { total_bytes: bytes.length, chunk_bytes: bytes.length, sha256: sha(bytes) });
    assert.equal(created.status, 201);
    const url = '/v1/relay/render/uploads/' + created.body.upload.id;
    assert.equal((await call(url + '/chunks/0', bytes, 'PUT', 'owner', { 'Content-Type': 'application/octet-stream', 'X-Upload-SHA256': sha(bytes) })).status, 200);
    assert.equal((await call(url + '/complete')).status, 200);
    return created.body.upload.id;
  }
  async function terminal(url, headers) {
    for (let n = 0; n < 200; n++) { const job = (await call(url, undefined, 'GET', 'owner', headers)).body.job; if (['failed', 'completed', 'cancelled', 'quarantined'].includes(job?.status)) return job; await delay(5); }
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
    rejectVideo = false;
    delete config.validationEvidence;
    const fixture = VIDEO_ACCEPTANCE_FIXTURES[0];
    const fixtureBytes = await fs.readFile(path.join(__dirname, 'fixtures/upscale-video', `${fixture.name}.mkv`));
    assert.equal(sha(fixtureBytes), fixture.sha256);
    allowedSourceHash = new Set(VIDEO_ACCEPTANCE_FIXTURES.map(value => value.sha256));
    const fixtureId = await upload(fixtureBytes);
    const fixturePayload = { ...payload, upload_id: fixtureId };
    const fixtureRequest = { request_id: 'acceptance', payload: fixturePayload };
    const operatorCall = (url, request, method, owner) => call(url, request, method, owner, operatorHeaders);
    assert.equal((await call(operatorPrefix, fixtureRequest)).status, 404);
    assert.equal((await call(operatorPrefix, fixtureRequest, 'POST', 'owner', { [OPERATOR_VIDEO_HEADER]: '0'.repeat(64) })).status, 404);
    assert.equal((await operatorCall(operatorPrefix, fixtureRequest, 'POST', 'invalid')).status, 403);
    assert.equal((await operatorCall(operatorPrefix, fixtureRequest, 'POST', 'other')).status, 404);
    assert.equal((await operatorCall(operatorPrefix, undefined, 'OPTIONS')).status, 404);
    assert.equal((await operatorCall(`${operatorPrefix}?token=ignored`, fixtureRequest)).status, 400);
    assert.equal((await operatorCall(operatorPrefix, body)).body.code, 'upscale_acceptance_fixture_invalid');
    assert.equal((await operatorCall(prefix, fixtureRequest)).status, 503);
    assert.equal((await call('/v1/relay/jobs/upscale', fixtureRequest, 'POST', 'owner', { ...operatorHeaders, Prefer: 'respond-async' })).status, 503);

    const beforeOperator = starts;
    let releaseOperatorBlocker;
    const operatorBlocker = jobManager.run({ provider: 'local-image', type: 'images' }, () => new Promise(resolve => { releaseOperatorBlocker = resolve; }));
    try {
      const queued = await operatorCall(operatorPrefix, fixtureRequest);
      assert.equal(queued.status, 202);
      const acceptedFixture = queued.body.job;
      assert.equal(acceptedFixture.status, 'queued');
      assert.equal(acceptedFixture.acceptance_only, true);
      assert.equal(acceptedFixture.serving_evidence, false);
      assert.equal((await operatorCall(operatorPrefix, fixtureRequest)).body.job.id, acceptedFixture.id);
      assert.equal((await operatorCall(operatorPrefix, { ...fixtureRequest, request_id: 'second-operator-job' })).status, 429);
      assert.equal((await operatorCall(`${prefix}/${acceptedFixture.id}`, undefined, 'GET')).status, 404);
      assert.equal((await operatorCall(acceptedFixture.status_url, undefined, 'GET', 'other')).status, 404);
      assert.equal((await call(acceptedFixture.status_url, undefined, 'GET')).status, 404);
      assert.equal((await operatorCall(acceptedFixture.status_url, undefined, 'DELETE')).body.job.status, 'cancelled');
      assert.equal(starts, beforeOperator, 'Queued operator cancellation never starts a worker');
    } finally { releaseOperatorBlocker({ success: true }); await operatorBlocker; }
    assert.equal((await call(`/v1/relay/render/uploads/${fixtureId}`, undefined, 'DELETE')).status, 200);

    const tamperedId = await upload(fixtureBytes);
    const tamperedDirectory = path.join(root, 'uploads', tamperedId);
    const tamperedName = (await fs.readdir(tamperedDirectory)).find(name => name.endsWith('.chunk'));
    assert.ok(tamperedName);
    const tamperedChunk = path.join(tamperedDirectory, tamperedName);
    const tamperedBytes = await fs.readFile(tamperedChunk);
    tamperedBytes[tamperedBytes.length - 1] ^= 0x80;
    await fs.writeFile(tamperedChunk, tamperedBytes);
    const tampered = await operatorCall(operatorPrefix, { request_id: 'tampered-fixture', payload: { ...fixturePayload, upload_id: tamperedId } });
    assert.equal(tampered.status, 202);
    assert.equal((await terminal(tampered.body.job.status_url, operatorHeaders)).status, 'failed');
    assert.equal(starts, beforeOperator, 'Exact bytes are checked before either decoder starts');
    const acceptanceOptions = { port: server.address().port, origin, bridgeToken: 'owner', acceptanceToken: operatorToken };
    repliesToDrop = 1;
    const result = await runAcceptance(acceptanceOptions);
    assert.equal(result.state, 'fixture_http_passed', JSON.stringify(result));
    assert.equal(result.serving_evidence, false);
    assert.equal(result.cases.length, 4);
    assert.equal(starts, beforeOperator + 4);
    assert.equal(droppedAdmissions.length, 1);
    assert.equal(result.cases[0].job_id, droppedAdmissions[0].job.id);
    assert.equal(result.cases[0].request_id, droppedAdmissions[0].job.request_id);
    const completedPath = `${operatorPrefix}/${result.cases[0].job_id}/artifacts/result`;
    assert.equal((await call(completedPath, undefined, 'GET')).status, 404);
    assert.equal((await operatorCall(completedPath, undefined, 'GET', 'other')).status, 404);
    assert.equal((await operatorCall(`${prefix}/${result.cases[0].job_id}/artifacts/result`, undefined, 'GET')).status, 404);
    assert.equal(routes.availability().operational, false);
    assert.equal(routes.availability().real_container_validated, false);

    let releaseLostReplyBlocker;
    const lostReplyBlocker = jobManager.run({ provider: 'local-image', type: 'images' }, () => new Promise(resolve => { releaseLostReplyBlocker = resolve; }));
    try {
      repliesToDrop = 2;
      const lost = await runAcceptance(acceptanceOptions);
      assert.equal(lost.state, 'incomplete');
      assert.equal(lost.cases.length, 1);
      const recovery = lost.cases[0];
      assert.equal(recovery.admission_uncertain, true);
      assert.equal(recovery.termination_confirmed, false);
      assert.equal(recovery.upload_delete_status, 409);
      assert.equal(droppedAdmissions.length, 3);
      const [, first, replay] = droppedAdmissions;
      assert.equal(replay.replayed, true);
      assert.equal(replay.job.id, first.job.id);
      assert.equal(recovery.request_id, first.job.request_id);
      const recovered = await operatorCall(operatorPrefix, { request_id: recovery.request_id, payload: { ...fixturePayload, upload_id: recovery.upload_id } });
      assert.equal(recovered.body.job.id, first.job.id);
      assert.equal((await operatorCall(first.job.status_url, undefined, 'DELETE')).body.job.status, 'cancelled');
      assert.equal((await call(`/v1/relay/render/uploads/${recovery.upload_id}`, undefined, 'DELETE')).status, 200);
      assert.equal(starts, beforeOperator + 4);
    } finally { releaseLostReplyBlocker({ success: true }); await lostReplyBlocker; }

    uncertain = true;
    const uncertainId = await upload(fixtureBytes);
    const quarantined = await operatorCall(operatorPrefix, { request_id: 'uncertain-verifier', payload: { ...fixturePayload, upload_id: uncertainId } });
    const quarantinedJob = await terminal(quarantined.body.job.status_url, operatorHeaders);
    assert.equal(quarantinedJob.status, 'quarantined'); assert.deepEqual(quarantinedJob.artifacts, []);
    assert.equal(quarantinedJob.serving_evidence, false);
    assert.equal((await operatorCall(`${quarantinedJob.status_url}/artifacts/result`, undefined, 'GET')).status, 404);
    assert.equal(jobManager.running.size, 1, 'Uncertain verifier retains the GPU lane');
    assert.equal((await call('/v1/relay/render/uploads/' + uncertainId, undefined, 'DELETE')).status, 409, 'Uncertain worker preserves the upload pin');
    await assert.rejects(routes.close(), /unconfirmed/);
    assert.ok(artifactStore.lock.fd >= 0, 'Quarantine retains the store lock until supervised recovery');
    console.log('upscale coordinator route tests passed');
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    // Quarantined test marker is intentionally left until the owning root is
    // removed here, after both injected test workers have returned.
    await routes.close().catch(error => { if (!/unconfirmed/.test(error.message)) throw error; });
    await uploads.close(); if (thirdStorePromise) await (await thirdStorePromise).close();
    // The mock workers have returned; release only the fixture's OS lock.
    await artifactStore.lock.close();
    await fs.rm(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

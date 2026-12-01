'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { runSession, IMAGE_MODELS, IMAGE_FIXTURE_SHA256 } = require('../scripts/build44-upscale-acceptance');
const { png } = require('../scripts/upscale-image-acceptance');
const { CANDIDATE_IMAGE_ID, CANDIDATE_WORKER_SHA256, PROFILES } = require('../src/upscale-image-sandbox');
const { OPERATOR_IMAGE_UPSCALE_PATH: IMAGE } = require('../src/upscale-image-e2e');
const { OPERATOR_VIDEO_PREFIX: VIDEO, OPERATOR_VIDEO_HEADER, VIDEO_ACCEPTANCE_FIXTURES } = require('../src/upscale-video-operator-acceptance');
const { EXPERIMENT_IMAGE } = require('../src/upscale-video-sandbox');
const { MODELS: VIDEO_MODELS } = require('../src/upscale-sandbox');
const { boundedCleanup } = require('../scripts/upscale-video-http-acceptance');

const UPLOAD = '/v1/relay/render/uploads';
const origin = 'https://paired.test';
const bridgeToken = 'paired-credential-not-for-evidence';
const acceptanceToken = 'a'.repeat(64);
const privateQueueDetail = 'other-private-queue-detail-not-for-evidence';
const digest = value => createHash('sha256').update(value).digest('hex');
const videoOutput = Buffer.from('1a45dfa3' + '99'.repeat(150), 'hex');

async function harness(fault, execute = config => runSession(config)) {
  const recent = [], uploaded = new Map(), videos = new Map(), images = new Map(), calls = [];
  let markImageStarted, releaseImage;
  const imageStarted = new Promise(resolve => { markImageStarted = resolve; });
  const imageReleased = new Promise(resolve => { releaseImage = resolve; });
  let queueId = 0;
  let firstImageId;
  const server = http.createServer(async (req, res) => {
    try {
      const { method, url } = req;
      const parts = [];
      for await (const part of req) parts.push(part);
      const bytes = Buffer.concat(parts);
      const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
      const binary = (mime, data) => res.writeHead(200, { 'Content-Type': mime, 'Content-Length': data.length }).end(data);
      const deny = status => json(status, { success: false });
      const input = () => JSON.parse(bytes.toString());
      calls.push({ method, url });
      if (url === '/v1/status') {
        assert.match(req.headers.origin, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
        const jobs = { running_count: 0, queued_count: 0, active: [], queued: [], recent };
        return json(200, { success: true, jobs });
      }
      if (url.startsWith(VIDEO) && req.headers[OPERATOR_VIDEO_HEADER] !== acceptanceToken) return deny(404);
      if (req.headers.origin !== origin || req.headers['x-alorbach-bridge-token'] !== bridgeToken) return deny(403);
      const record = (request_id, model, type, status = 'completed') => {
        const id = ++queueId;
        if (fault !== 'missing_queue_history') recent.push({ id, request_id, model, type, status, provider: 'local-upscale',
          finished_at: Date.now(), session_input: privateQueueDetail });
        return id;
      };
      if (url === IMAGE) {
        const request_id = req.headers['x-alorbach-request-id'];
        firstImageId ??= request_id;
        markImageStarted();
        const jobToken = req.headers['x-alorbach-job-token'];
        const requestHash = req.headers['x-alorbach-request-hash'];
        const payload = JSON.parse(Buffer.from(req.headers['x-alorbach-upscale-payload'], 'base64url'));
        const { model, scale } = payload;
        assert.equal(digest(bytes), IMAGE_FIXTURE_SHA256);
        assert.equal(payload.source_checksum, IMAGE_FIXTURE_SHA256);
        assert.equal(payload.provider, 'local-upscale');
        assert.equal(scale, PROFILES[model].scale);
        if (fault === 'lost_image_reply') return res.destroy();
        if (fault === 'hold_image_until_cancel') {
          await imageReleased;
          record(request_id, model, 'upscale', 'cancelled');
          return json(409, { success: false, category: 'cancelled', termination_confirmed: true });
        }
        if (fault === 'confirmed_image_failure') {
          record(request_id, model, 'upscale', 'failed');
          return json(503, { success: false, termination_confirmed: true });
        }
        const local_job_id = record(request_id, model, 'upscale');
        const { width, height } = payload.output_print, image = png(width, height);
        const artifact_url = `${IMAGE}/${request_id}/artifact`;
        images.set(artifact_url, image);
        const response = { model, output: { width, height, mime_type: 'image/png', byte_size: image.length,
          checksum: fault === 'bad_image_hash' ? 'f'.repeat(64) : digest(image) },
          provenance: { model_id: model, native_scale: scale, weight_checksum: PROFILES[model].checksum } };
        return json(200, { success: true, local_job_id, request_id, operator_test: true, publication_approved: false, sandboxed: true,
          termination_confirmed: true, image_id: CANDIDATE_IMAGE_ID, worker_sha256: CANDIDATE_WORKER_SHA256, artifact_url, response,
          gateway_completion: { job_token: jobToken, request_hash: requestHash, result: response } });
      }
      if (url === `${IMAGE}/cancel`) {
        assert.equal(input().request_id, firstImageId);
        releaseImage();
        return json(200, { success: true, status: 'cancelling' });
      }
      if (images.has(url)) return binary('image/png', images.get(url));
      if (url === UPLOAD && method === 'POST') {
        const { total_bytes, chunk_bytes, sha256 } = input();
        assert.equal(total_bytes, chunk_bytes);
        const fixture = VIDEO_ACCEPTANCE_FIXTURES.find(item => item.sha256 === sha256 && item.sizeBytes === total_bytes);
        assert.ok(fixture);
        const id = randomUUID();
        const upload = { id, sha256, totalBytes: total_bytes, complete: false };
        uploaded.set(id, { upload, fixture });
        if (fault === 'lost_upload_reply') return res.destroy();
        return json(201, { success: true, upload });
      }
      if (url.startsWith(`${UPLOAD}/`)) {
        const [id, action] = url.slice(UPLOAD.length + 1).split('/');
        const item = uploaded.get(id);
        if (!item) return deny(404);
        if (action === 'chunks') {
          assert.equal(digest(bytes), item.upload.sha256);
          assert.equal(req.headers['x-upload-sha256'], item.upload.sha256);
          return json(200, { success: true, upload: item.upload });
        }
        if (action === 'complete') {
          item.upload.complete = true;
          return json(200, { success: true, upload: item.upload });
        }
        if (method === 'DELETE') {
          if (fault !== 'upload_not_removed') uploaded.delete(id);
          return json(200, { success: true, upload: { removed: true } });
        }
        return json(200, { success: true, upload: item.upload });
      }
      if (url === VIDEO) {
        const { request_id, payload } = input();
        const item = uploaded.get(payload.upload_id);
        assert.equal(item?.upload.complete, true);
        const id = randomUUID(), status_url = `${VIDEO}/${id}`, artifactRoute = `${status_url}/artifacts/result`;
        const job = { id, request_id, status_url, cancel_url: `${status_url}/cancel`, status: 'completed',
          termination_confirmed: true, acceptance_only: true, serving_evidence: false, fixture: item.fixture.name,
          image_id: EXPERIMENT_IMAGE, content_verified: true,
          artifacts: [{ url: artifactRoute, mime_type: 'video/x-matroska', sha256: digest(videoOutput), size_bytes: videoOutput.length }] };
        const queueRequestId = fault === 'mismatched_video_queue_request' ? randomUUID() : id;
        record(queueRequestId, VIDEO_MODELS[payload.scale], 'upscale-video-acceptance');
        if (fault === 'reused_video_queue_id') recent.at(-1).id = recent[0].id;
        videos.set(id, job);
        if (fault === 'lost_video_reply') return res.destroy();
        if (fault === 'wrong_video_job') return json(202, { success: true, job: { ...job, request_id: 'other-request' } });
        return json(202, { success: true, job: { ...job, status: 'queued' } });
      }
      if (url.startsWith(`${VIDEO}/`)) {
        const [id, action] = url.slice(VIDEO.length + 1).split('/');
        const job = videos.get(id);
        if (!job) return deny(404);
        if (action === 'artifacts') return binary('video/x-matroska', videoOutput);
        if (fault === 'quarantined_video') return json(200, { success: true, job: { ...job, status: 'quarantined', termination_confirmed: false } });
        return json(200, { success: true, job });
      }
      return deny(404);
    } catch (error) {
      server.emit('testError', error);
      res.destroy();
    }
  });
  let failure;
  server.on('testError', error => { failure = error; });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = { port: server.address().port, origin, bridgeToken, acceptanceToken, sessionId: '0123456789abcdef'.repeat(2), trayPid: 21, serverPid: 22 };
  try {
    const report = await execute(config, imageStarted);
    if (failure) throw failure;
    return { ...report, calls, remainingUploads: uploaded.size };
  } finally { await new Promise(resolve => server.close(resolve)); }
}

async function runClientProcess(fault, abandon) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'build44-acceptance-test-'));
  try {
    const run = async (config, imageStarted) => {
      const child = spawn(process.execPath, [require.resolve('../scripts/build44-upscale-acceptance'), directory],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      const output = [];
      child.stdout.on('data', chunk => output.push(chunk));
      child.stderr.on('data', chunk => output.push(chunk));
      const closed = once(child, 'close');
      child.stdin.write(JSON.stringify(config) + '\n');
      if (abandon) {
        await Promise.race([imageStarted, closed.then(() => { throw new Error('Client exited before cancellation test.'); })]);
        child.stdin.end();
      }
      const [code] = await closed;
      assert.equal(code, 0);
      assert.equal(output.length, 0);
      return {};
    };
    const { calls } = await harness(fault, run);
    assert.deepEqual((await fs.readdir(directory)).sort(), ['session-result.pending.json', 'video-report.json']);
    const sessionRaw = await fs.readFile(path.join(directory, 'session-result.pending.json'), 'utf8');
    const videoRaw = await fs.readFile(path.join(directory, 'video-report.json'), 'utf8');
    const session = JSON.parse(sessionRaw);
    assert.equal(session.video_report_sha256, digest(videoRaw));
    for (const secret of [bridgeToken, acceptanceToken, origin, privateQueueDetail]) assert.equal((sessionRaw + videoRaw).includes(secret), false);
    return { session, calls };
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

test('the client reads credentials on stdin and creates only hash-bound candidate evidence', { timeout: 10000 }, async () => {
  const { session } = await runClientProcess('lost_video_reply');
  assert.equal(session.safe_to_stop, false);
});

test('disconnecting the parent control pipe aborts every new admission and cancels only the in-flight image', { timeout: 10000 }, async () => {
  const { session, calls } = await runClientProcess('hold_image_until_cancel', true);
  assert.equal(session.safe_to_stop, false);
  assert.equal(session.image_cases.length, 1);
  assert.equal(session.image_cases[0].terminal_status, 'cancelled');
  assert.equal(session.image_cases[0].termination_confirmed, true);
  assert.equal(calls.filter(item => item.url === IMAGE).length, 1);
  assert.equal(calls.filter(item => item.url === `${IMAGE}/cancel`).length, 1);
  assert.equal(calls.some(item => item.url === UPLOAD), false);
});

test('video cleanup requests share one absolute budget, including the final absence check', () => {
  let now = 0;
  const request = (method, route, payload, headers, { timeoutMs }) => timeoutMs;
  const cleanup = boundedCleanup(request, () => now);
  assert.equal(cleanup('DELETE', UPLOAD), 30000);
  now = 115000;
  assert.equal(cleanup('GET', UPLOAD), 5000);
  now = 120000;
  assert.throws(() => cleanup('GET', UPLOAD), /acceptance_cleanup_timeout/);
});

test('Build44 records four images and both fixed video fixtures at 2x and 4x over loopback HTTP', async () => {
  const { session, video, calls, remainingUploads } = await harness();
  assert.equal(session.state, 'passed');
  assert.equal(session.safe_to_stop, true);
  assert.equal(session.serving_evidence, false);
  assert.equal(video.state, 'fixture_http_passed');
  assert.deepEqual(session.image_cases.map(item => item.model), IMAGE_MODELS);
  assert.deepEqual(session.image_cases.map(item => item.queue_job_id), [1, 2, 3, 4]);
  assert.deepEqual(session.video_checks.map(item => item.queue_job_id), [5, 6, 7, 8]);
  assert.deepEqual(session.video_checks.map(check => [check.job_id, check.request_id, check.queue_request_id]),
    video.cases.map(item => [item.job_id, item.request_id, item.job_id]));
  assert.deepEqual(video.cases.map(item => [item.fixture, item.requested_scale]), [['no-audio', 2], ['no-audio', 4], ['with-pcm', 2], ['with-pcm', 4]]);
  assert.equal(remainingUploads, 0);
  assert.ok(session.image_cases.every(item => item.termination_confirmed && item.output_integrity_verified &&
    item.publication_approved === false && item.wrong_bridge_token_artifact_status === 403 && item.public_artifact_status === 404));
  assert.ok(session.video_checks.every(item => item.upload_cleanup_confirmed && item.terminal_observed && item.worker_termination_confirmed));
  assert.equal(calls.some(item => item.method === 'POST' && item.url.endsWith('/cancel')), false);
  const evidence = JSON.stringify({ session, video });
  for (const secret of [bridgeToken, acceptanceToken, origin, privateQueueDetail, 'job_token', 'request_hash']) {
    assert.equal(evidence.includes(secret), false);
  }
});

test('lost image completion cancels only its own request and does not infer a stopped worker', async () => {
  const { session, calls } = await harness('lost_image_reply');
  assert.equal(session.safe_to_stop, false);
  assert.equal(session.image_cases.length, 1);
  assert.equal(session.image_cases[0].termination_confirmed, false);
  assert.equal(session.image_cases[0].cancel_status, 200);
  assert.equal(calls.some(item => item.url === UPLOAD), false);
});

test('a confirmed image worker failure records termination without asserting operator metadata', async () => {
  const { session, video } = await harness('confirmed_image_failure');
  assert.equal(session.state, 'incomplete');
  assert.equal(session.safe_to_stop, true);
  assert.equal(session.image_cases[0].terminal_status, 'failed');
  assert.equal(session.image_cases[0].termination_confirmed, true);
  assert.equal(session.image_cases[0].publication_approved, undefined);
  assert.equal(video.cases.length, 0);
});

test('a completed image with a mismatched artifact is an integrity failure', async () => {
  const { session } = await harness('bad_image_hash');
  assert.equal(session.state, 'incomplete');
  assert.equal(session.safe_to_stop, true);
  assert.equal(session.image_cases[0].outcome, 'failed');
  assert.equal(session.image_cases[0].output_integrity_verified, false);
});

test('a terminal response without a matching shared queue record stays unconfirmed', async () => {
  const { session } = await harness('missing_queue_history');
  assert.equal(session.safe_to_stop, false);
  assert.equal(session.image_cases[0].termination_confirmed, false);
});

for (const fault of ['mismatched_video_queue_request', 'reused_video_queue_id']) {
  test(`Build44 rejects ${fault} despite a confirmed HTTP worker result`, async () => {
    const { session, video } = await harness(fault);
    assert.equal(video.cases.length, 1);
    assert.equal(video.cases[0].termination_confirmed, true);
    assert.equal(session.video_checks[0].queue_request_id, undefined);
    assert.equal(session.video_checks[0].queue_job_id, undefined);
    assert.equal(session.video_checks[0].safe_to_stop, false);
    assert.equal(session.safe_to_stop, false);
  });
}

for (const fault of ['lost_video_reply', 'wrong_video_job', 'lost_upload_reply', 'quarantined_video', 'upload_not_removed']) {
  test(`Build44 fails closed on ${fault}`, async () => {
    const { session, video, calls } = await harness(fault);
    assert.equal(session.state, 'incomplete');
    assert.equal(session.safe_to_stop, false);
    assert.equal(video.cases.length, 1);
    assert.equal(session.video_checks[0].safe_to_stop, false);
    if (fault === 'lost_video_reply' || fault === 'wrong_video_job') {
      assert.equal(video.cases[0].admission_uncertain, true);
      assert.equal(calls.filter(item => item.method === 'POST' && item.url === VIDEO).length, 1);
      assert.equal(calls.some(item => item.method === 'DELETE' && item.url.startsWith(VIDEO)), false);
    }
  });
}

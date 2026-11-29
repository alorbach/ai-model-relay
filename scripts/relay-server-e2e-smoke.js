'use strict';
// Explicit isolated operator acceptance: real createServer dispatcher and Docker
// workers, ephemeral loopback port/state/storage. Never opens the running relay.
const assert = require('assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { createDockerHarness, cleanupAcceptance, listenLoopback } = require('./relay-server-e2e-lifecycle');
const [dockerExecutable, encodeImage, asrImage, fixturePath, reportPath, blenderImage] = process.argv.slice(2);
for (const value of [dockerExecutable, fixturePath, reportPath]) assert.ok(path.isAbsolute(value || ''), 'Absolute Docker, WAV and report paths required');
for (const value of [encodeImage, asrImage, ...(blenderImage ? [blenderImage] : [])]) assert.match(value, /^sha256:[a-f0-9]{64}$/);
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const host = process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
const origin = 'https://relay-server-smoke.invalid';
const token = crypto.randomBytes(32).toString('hex'), other = crypto.randomBytes(32).toString('hex');
const harness = createDockerHarness({ dockerExecutable, host });
const { names, trackedSpawn, cli } = harness;
function canonicalWav(data) {
  assert.equal(data.toString('ascii', 0, 4), 'RIFF'); assert.equal(data.toString('ascii', 8, 12), 'WAVE');
  let samples, format = false;
  for (let offset = 12; offset + 8 <= data.length;) {
    const type = data.toString('ascii', offset, offset + 4), size = data.readUInt32LE(offset + 4);
    assert.ok(offset + 8 + size <= data.length);
    if (type === 'fmt ') {
      assert.equal(data.readUInt16LE(offset + 8), 1); assert.equal(data.readUInt16LE(offset + 10), 1);
      assert.equal(data.readUInt32LE(offset + 12), 16000); assert.equal(data.readUInt16LE(offset + 22), 16); format = true;
    }
    if (type === 'data') samples = data.subarray(offset + 8, offset + 8 + size);
    offset += 8 + size + size % 2;
  }
  assert.ok(format && samples?.length && samples.length % 2 === 0);
  const header = Buffer.alloc(44); header.write('RIFF'); header.writeUInt32LE(36 + samples.length, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}
const report = { success: false, timestamp: new Date().toISOString(), create_server_dispatcher: true,
  image_ids: { encode: encodeImage, asr: asrImage, ...(blenderImage ? { blender: blenderImage } : {}) },
  running_relay_modified: false, user_state_accessed: false, host_asr_invoked: false, isolated_state: true,
  docker_environment_minimized: true, docker_cli_timeout_ms: 30000, docker_cli_kill_wait_ms: 2000 };
let root, server, failure;
async function main() {
  // The outer try/finally owns the root from the moment allocation succeeds,
  // including failures while creating state or importing server dependencies.
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-server-e2e-'));
  const state = path.join(root, 'state');
  fs.mkdirSync(state, { mode: 0o700 });
  // Prevent module-level legacy-state migration before importing the server.
  fs.writeFileSync(path.join(state, 'state.json'), '{}', { mode: 0o600 });
  process.env.AI_MODEL_RELAY_STATE_DIR = state;
  const { createServer } = require('../src/server');
  const relaySettings = require('../src/relay-settings');
  const { JobManager } = require('../src/job-manager');
  const maximum = 1024 ** 3;
  const settings = { blender: relaySettings.normalizeBlender({ storage: { max_total_bytes: maximum },
    limits: { max_output_bytes: 64 * 1024 ** 2, timeout_ms: 120000 } }), cli_paths: {} };
  const security = { MAX_BODY_BYTES: 12 * 1024 ** 2, normalizeOrigin: v => v === origin ? origin : '',
    isLocalAddress: req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress),
    getPairing: v => v === origin ? { token } : null, validateBridgeToken: (v, secret) => v === origin && [token, other].includes(secret) };
  const jobManager = new JobManager();
  const config = (imageId, name, validationEvidence) => ({ enabled: true, dockerExecutable, imageId, spawn: trackedSpawn,
    timeoutMs: 120000, artifactRoot: path.join(root, name), artifactPrivateRootConfirmed: true, validationEvidence: { image_id: imageId, ...validationEvidence } });
  server = createServer({ security, jobManager, backends: {}, codex: {}, statusCache: {}, backgroundRefresh: false,
    relaySettings: { settings: () => settings },
    renderCapabilities: { snapshot: async () => ({ success: true }) },
    renderUploads: { enabled: true, root: path.join(root, 'uploads'), privateRootConfirmed: true },
    encodeSandbox: config(encodeImage, 'encode', { nvenc_encode_verified: true, independent_video_verifier_verified: true }),
    asrSandbox: config(asrImage, 'asr', { cuda_asr_verified: true, word_timestamps_verified: true, cancellation_removal_verified: true }),
    blenderSandbox: blenderImage ? { ...config(blenderImage, 'blender', {}), labTrustedPythonOnly: true } : {} });
  await listenLoopback(server);
  function call(target, body, method = 'POST', secret = token, headers = {}) {
    const bytes = Buffer.isBuffer(body) ? body : body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: target, method, headers: {
        Origin: origin, 'X-Alorbach-Bridge-Token': secret, 'Content-Type': 'application/json', 'Content-Length': bytes.length, ...headers } }, res => {
        const parts = []; res.on('data', chunk => parts.push(chunk)); res.on('error', reject);
        res.on('end', () => { const data = Buffer.concat(parts); try { resolve({ status: res.statusCode, bytes: data,
          body: res.headers['content-type']?.startsWith('application/json') ? JSON.parse(data.toString() || '{}') : data.toString() }); } catch (error) { reject(error); } });
      }); req.setTimeout(150000, () => req.destroy(new Error('HTTP acceptance request timeout'))); req.on('error', reject); req.end(bytes);
    });
  }
  const caps = async () => { const response = await call('/v1/relay/render/capabilities', undefined, 'GET'); assert.equal(response.status, 200); return response.body; };
  const budget = async () => (await caps()).blender_sandbox.storage;
  async function upload(bytes) {
    const chunkSize = 1024 ** 2;
    const created = await call('/v1/relay/render/uploads', { total_bytes: bytes.length, chunk_bytes: Math.min(bytes.length, chunkSize), sha256: sha(bytes) });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const url = '/v1/relay/render/uploads/' + created.body.upload.id;
    assert.equal((await call(url, undefined, 'GET', other)).status, 404);
    for (let index = 0, offset = 0; offset < bytes.length; index++, offset += chunkSize) {
      const chunk = bytes.subarray(offset, offset + chunkSize);
      assert.equal((await call(url + '/chunks/' + index, chunk, 'PUT', token, { 'Content-Type': 'application/octet-stream', 'X-Upload-SHA256': sha(chunk) })).status, 200);
    }
    assert.equal((await call(url + '/complete')).status, 200);
    return { id: created.body.upload.id, url };
  }
  async function terminal(url) {
    const deadline = Date.now() + 150000;
    while (Date.now() < deadline) {
      const response = await call(url, undefined, 'GET'); assert.equal(response.status, 200);
      if (['completed', 'failed', 'cancelled', 'quarantined', 'partial'].includes(response.body.job.status)) return response.body.job;
      await delay(100);
    }
    throw new Error('HTTP acceptance job deadline exceeded');
  }
  async function submit(prefix, payload, requestId) {
    const body = { request_id: requestId, payload };
    assert.equal((await call(prefix, body, 'POST', 'invalid')).status, 403);
    assert.equal((await call(prefix, body, 'POST', other)).status, 404);
    const accepted = await call(prefix, body); assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
    assert.equal((await call(prefix, body)).body.job.id, accepted.body.job.id);
    assert.equal((await call(accepted.body.job.status_url, undefined, 'GET', other)).status, 404);
    return accepted.body.job;
  }
  async function artifacts(job) {
    assert.equal(job.status, 'completed', JSON.stringify(job)); assert.equal(job.termination_confirmed, true);
    const results = [];
    for (const artifact of job.artifacts) {
      const response = await call(artifact.url, undefined, 'GET'); assert.equal(response.status, 200);
      assert.equal(response.bytes.length, artifact.size_bytes); assert.equal(sha(response.bytes), artifact.sha256);
      assert.equal((await call(artifact.url, undefined, 'GET', other)).status, 404);
      results.push({ artifact, response });
    }
    return results;
  }
  const availability = await caps();
  assert.equal(availability.encode_sandbox.operational, true); assert.equal(availability.asr_sandbox.operational, true);
  report.availability = { encode_operational: true, asr_operational: true };
  const fixtureName = 'relay-server-fixture-' + crypto.randomUUID();
  const video = await cli(['run', '--name', fixtureName, '--pull', 'never', '--runtime', 'runc', '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--memory', '512m', '--memory-swap', '512m', '--cpus', '2', '--pids-limit', '64', '--env', 'NVIDIA_VISIBLE_DEVICES=void', '--entrypoint', '/usr/bin/ffmpeg', encodeImage,
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=256x256:rate=30:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1']);
  await cli(['container', 'rm', '--force', fixtureName]);
  const audio = canonicalWav(await fsp.readFile(fixturePath));
  report.fixtures = { video: { size_bytes: video.length, sha256: sha(video) }, wav: { size_bytes: audio.length, sha256: sha(audio) } };
  const videoSource = await upload(video), audioSource = await upload(audio);
  report.shared_budget_after_uploads = await budget();
  assert.equal(report.shared_budget_after_uploads.reserved_bytes, video.length + audio.length);
  report.encode = [];
  for (const preset of ['h264-nvenc', 'hevc-nvenc']) {
    const started = Date.now();
    const accepted = await submit('/v1/relay/jobs/encode', { upload_id: videoSource.id, source_mime_type: 'video/mp4', width: 256, duration_seconds: 1, preset }, preset);
    const completed = await terminal(accepted.status_url), downloaded = await artifacts(completed);
    assert.equal(downloaded.length, 1);
    report.encode.push({ preset, elapsed_ms: Date.now() - started, ...(({ size_bytes, sha256 }) => ({ size_bytes, sha256 }))(downloaded[0].artifact) });
    console.log('createServer HTTP ' + preset + ' completed, artifact hash verified');
  }
  const asrPayload = { upload_id: audioSource.id, source_mime_type: 'audio/wav', language: 'en' };
  const started = Date.now(), accepted = await submit('/v1/relay/jobs/asr', asrPayload, 'asr');
  assert.equal((await call('/v1/relay/jobs/asr', { request_id: 'asr', payload: { ...asrPayload, language: 'de' } })).status, 409);
  const asrJob = await terminal(accepted.status_url), downloaded = await artifacts(asrJob);
  assert.equal(downloaded.length, 2);
  const json = downloaded.find(item => item.artifact.index === 'json').response.body;
  const srt = downloaded.find(item => item.artifact.index === 'srt').response.body;
  assert.ok(json.words.length > 0 && json.segments.length > 0); assert.equal(json.srt, srt);
  report.asr = { elapsed_ms: Date.now() - started, word_count: json.words.length, segment_count: json.segments.length,
    normalized_reference_match: json.text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() === 'this is a short test speech is recognized safely inside a sandbox',
    artifacts: downloaded.map(({ artifact: { index, size_bytes, sha256 } }) => ({ index, size_bytes, sha256 })) };
  assert.equal(report.asr.normalized_reference_match, true);
  console.log('createServer HTTP CUDA ASR completed, JSON/SRT words and hashes verified');
  report.shared_budget_after_artifacts = await budget();
  const artifactBytes = report.encode.reduce((n, item) => n + item.size_bytes, 0) + report.asr.artifacts.reduce((n, item) => n + item.size_bytes, 0);
  // Published workspaces retain their bounded control inputs until artifact TTL.
  assert.ok(report.shared_budget_after_artifacts.reserved_bytes >= video.length + audio.length + artifactBytes);
  report.auth_owner_idempotency = true;
  // Spend remaining capacity through an incomplete upload reservation only.
  // No large file allocation or client data is needed to prove cross-store quota.
  const ballastBytes = maximum - report.shared_budget_after_artifacts.reserved_bytes - 1024 ** 2;
  const ballast = await call('/v1/relay/render/uploads', { total_bytes: ballastBytes, chunk_bytes: 32 * 1024 ** 2, sha256: '0'.repeat(64) });
  assert.equal(ballast.status, 201, JSON.stringify(ballast.body));
  report.shared_budget_with_reservation = await budget();
  assert.equal(report.shared_budget_with_reservation.reserved_bytes, maximum - 1024 ** 2);
  const before = names.size;
  for (const [prefix, payload, expected] of [
    ['/v1/relay/jobs/encode', { upload_id: videoSource.id, source_mime_type: 'video/mp4', width: 256, duration_seconds: 1, preset: 'h264-nvenc' }, 'encode_artifact_quota'],
    ['/v1/relay/jobs/asr', asrPayload, 'asr_artifact_quota']]) {
    const response = await call(prefix, { request_id: expected, payload }); assert.equal(response.status, 202);
    const failed = await terminal(response.body.job.status_url); assert.equal(failed.status, 'failed'); assert.equal(failed.code, expected);
    assert.equal(failed.termination_confirmed, true); assert.equal(names.size, before, 'Quota must fail before any container create');
  }
  report.shared_budget_rejection_before_container_create = { encode: true, asr: true };
  assert.equal((await call('/v1/relay/render/uploads/' + ballast.body.upload.id, undefined, 'DELETE')).status, 200);
  assert.equal((await budget()).reserved_bytes, report.shared_budget_after_artifacts.reserved_bytes);
  if (blenderImage) {
    const scene = await upload(await fsp.readFile(path.join(__dirname, '..', 'sandbox', 'blender', 'synthetic-scene.py')));
    const payload = { upload_id: scene.id, input_type: 'python', width: 64, height: 64, frame_start: 1, frame_end: 1, frame_step: 1, fps: 24, samples: 1, output_format: 'png_zip' };
    const begin = Date.now(), response = await submit('/v1/relay/jobs/render/blender', payload, 'blender');
    const done = await terminal(response.status_url), result = await artifacts(done);
    assert.equal(result.length, 1);
    report.blender = { success: true, elapsed_ms: Date.now() - begin, artifacts: result.map(({ artifact: { index, size_bytes, sha256 } }) => ({ index, size_bytes, sha256 })) };
    assert.equal((await call(scene.url, undefined, 'DELETE')).status, 200);
    console.log('createServer HTTP Blender CUDA completed, streamed ZIP hash verified');
  } else report.blender = { skipped: true, reason: 'No independently selected immutable Blender image supplied' };
  assert.equal((await call(videoSource.url, undefined, 'DELETE')).status, 200);
  assert.equal((await call(audioSource.url, undefined, 'DELETE')).status, 200);
  report.source_pins_released = true;
  assert.equal(jobManager.running.size, 0); assert.equal(jobManager.queue.length, 0);
  report.shared_budget_final = await budget();
  report.checks_passed = true;
}
(async () => {
  try { await main(); } catch (error) { failure = error; report.failure = error.message; }
  finally {
    try {
      const errors = await cleanupAcceptance({ server, harness, root, report });
      if (errors.length) failure ||= new Error('Acceptance cleanup incomplete; see cleanup_errors');
    } catch (error) { report.cleanup_failure = error.message; failure ||= error; }
    report.success = report.checks_passed === true && !failure;
    await fsp.writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  }
  console.log(JSON.stringify(report, null, 2));
  if (failure) process.exitCode = 1;
})();

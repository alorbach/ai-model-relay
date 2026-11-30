'use strict';

// Archived direct-worker research harness. GPU execution through this path is
// blocked: its worker calls and private JobManager bypass the shared queue.
const assert = require('assert');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { Readable, PassThrough } = require('stream');
const { createUpscaleVideoSandbox, EXPERIMENT_IMAGE } = require('../src/upscale-video-sandbox');

async function coordinatorSmoke(config, bytes) {
  const fs = require('fs/promises'), path = require('path'), os = require('os'), http = require('http');
  const { createUpscaleRoutes, UPSCALE_PREFIX } = require('../src/upscale-coordinator-routes');
  const { createRenderUploadRoutes } = require('../src/render-upload-routes');
  const { RenderStorageBudget } = require('../src/render-storage-budget');
  const { JobManager } = require('../src/job-manager');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'upscale-smoke-'));
  const origin = 'https://upscale-smoke.example';
  const security = { normalizeOrigin: value => value, getPairing: () => true,
    validateBridgeToken: (value, token) => value === origin && token === 'synthetic-owner' };
  const requirePairing = req => security.validateBridgeToken(req.headers.origin, req.headers['x-alorbach-bridge-token']) ? origin : null;
  const storageBudget = new RenderStorageBudget(), jobManager = new JobManager();
  const uploads = createRenderUploadRoutes({ config: { enabled: true, root: path.join(root, 'uploads'), privateRootConfirmed: true }, storageBudget, security, requirePairing });
  const routes = createUpscaleRoutes({ config: { ...config, artifactRoot: path.join(root, 'artifacts'), artifactPrivateRootConfirmed: true,
    // Trusted test injection exercises integration; this is not production evidence.
    validationEvidence: { image_id: EXPERIMENT_IMAGE, cuda_upscale_verified: true, independent_video_verifier_verified: true, cancellation_removal_verified: true, hostile_input_limits_verified: true } },
    storageBudget, jobManager, security, requirePairing, uploads: uploads.blenderUploads });
  storageBudget.initializeWith(() => Promise.all([uploads.initializeStorage(), routes.initializeStorage()]));
  const server = http.createServer(async (req, res) => {
    try { const url = new URL(req.url, 'http://localhost'); if (await uploads.handle(req, res, url) || await routes.handle(req, res, url)) return; res.writeHead(404); res.end('{}'); }
    catch (error) { res.destroy(error); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const call = (url, body, method = 'POST', headers = {}) => new Promise((resolve, reject) => {
    const data = Buffer.isBuffer(body) ? body : body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: url, method,
      headers: { Origin: origin, 'X-Alorbach-Bridge-Token': 'synthetic-owner', 'Content-Type': 'application/json', 'Content-Length': data.length, ...headers } }, res => {
      const parts = []; res.on('data', chunk => parts.push(chunk)); res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, bytes: Buffer.concat(parts), type: res.headers['content-type'] }));
    }); req.on('error', reject); req.end(data);
  });
  const digest = data => crypto.createHash('sha256').update(data).digest('hex');
  try {
    const create = await call('/v1/relay/render/uploads', { total_bytes: bytes.length, chunk_bytes: bytes.length, sha256: digest(bytes) });
    assert.equal(create.status, 201);
    const uploadId = JSON.parse(create.bytes).upload.id, uploadUrl = '/v1/relay/render/uploads/' + uploadId;
    assert.equal((await call(uploadUrl + '/chunks/0', bytes, 'PUT', { 'Content-Type': 'application/octet-stream', 'X-Upload-SHA256': digest(bytes) })).status, 200);
    assert.equal((await call(uploadUrl + '/complete')).status, 200);
    const admitted = await call(UPSCALE_PREFIX, { request_id: 'real-synthetic', payload: { upload_id: uploadId, source_mime_type: 'video/x-matroska', scale: 2 } });
    assert.equal(admitted.status, 202);
    const statusUrl = JSON.parse(admitted.bytes).job.status_url, start = Date.now();
    let job;
    while (Date.now() - start < 300000) {
      job = JSON.parse((await call(statusUrl, undefined, 'GET')).bytes).job;
      if (['completed', 'failed', 'quarantined', 'cancelled'].includes(job.status)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(job.status, 'completed', job.code); assert.equal(job.termination_confirmed, true);
    const artifact = await call(job.artifacts[0].url, undefined, 'GET');
    assert.equal(artifact.status, 200); assert.equal(artifact.type, 'video/x-matroska');
    assert.equal(artifact.bytes.length, job.artifacts[0].size_bytes); assert.equal(digest(artifact.bytes), job.artifacts[0].sha256);
    assert.equal((await call(uploadUrl, undefined, 'DELETE')).status, 200);
    return { state: 'passed', protocol: 'upload/202/poll/artifact/cleanup', output_bytes: artifact.bytes.length };
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await routes.close(); await uploads.close();
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep + 'upscale-smoke-'));
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function main() {
  if (process.env.RELAY_UPSCALE_SMOKE !== '1') {
    console.log('Upscale direct-worker smoke skipped; real acceptance requires the existing shared production queue.'); return;
  }
  throw new Error('Direct GPU smoke is disabled: use the existing Relay HTTP shared queue for video acceptance; this archived harness is not release evidence.');
  /* Retain the research procedure below for inspection, never execution. */
  const docker = process.env.RELAY_UPSCALE_SMOKE_DOCKER;
  assert.ok(docker && require('path').isAbsolute(docker), 'Set the absolute Docker executable path');
  const host = process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
  const call = args => spawnSync(docker, ['--host', host, ...args], { windowsHide: true, timeout: 30000,
    maxBuffer: 4 * 1024 ** 2, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) } });
  const config = { enabled: true, dockerExecutable: docker, imageId: EXPERIMENT_IMAGE, timeoutMs: 240000 };
  const worker = createUpscaleVideoSandbox(config), verifier = createUpscaleVideoSandbox(config);
  const cases = [];
  let coordinator;
  for (const audio of [false, true]) {
    const name = 'relay-upscale-fixture-' + crypto.randomUUID();
    let bytes;
    try {
      const code = "import runpy, tempfile, sys; sys.path.insert(0, '/opt/relay'); from pathlib import Path; f=runpy.run_path('/opt/relay/experiment-acceptance.py')['fixture']; d=tempfile.TemporaryDirectory(dir='/tmp'); p=Path(d.name)/'source.mkv'; f(p," + (audio ? 'True' : 'False') + "); sys.stdout.buffer.write(p.read_bytes())";
      const created = call(['container', 'create', '--name', name, '--pull', 'never', '--runtime', 'runc', '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--pids-limit', '64', '--cpus', '2', '--memory', '3g', '--memory-swap', '3g', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=512m,mode=1777', '--env', 'NVIDIA_VISIBLE_DEVICES=void', '--entrypoint', '/usr/local/bin/python', EXPERIMENT_IMAGE, '-c', code]);
      assert.equal(created.status, 0, 'Fixture create failed');
      const started = call(['container', 'start', '--attach', name]);
      assert.equal(started.status, 0, started.stderr.toString()); bytes = started.stdout;
      const inspected = call(['container', 'inspect', '--format', '{{json .State}}', name]);
      assert.equal(inspected.status, 0);
      const state = JSON.parse(inspected.stdout.toString());
      assert.equal(state.Running, false); assert.equal(state.ExitCode, 0); assert.equal(state.OOMKilled, false);
    } finally {
      call(['container', 'rm', '--force', name]);
      const absent = call(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}']);
      assert.equal(absent.status, 0); assert.equal(absent.stdout.toString().trim(), '', 'Fixture removal unconfirmed');
    }
    for (const scale of [2, 4]) {
      const payload = { upload_id: crypto.randomUUID(), source_mime_type: 'video/x-matroska', scale };
      const output = new PassThrough(), parts = [];
      output.on('data', chunk => parts.push(chunk));
      const made = await worker.runStream(payload, {}, Readable.from([bytes]), output);
      assert.equal(made.success, true, made.code); assert.equal(made.termination_confirmed, true);
      output.end();
      const result = Buffer.concat(parts);
      assert.equal(result.length, made.size_bytes);
      const verified = await verifier.verifyVideo(payload, Readable.from([bytes]), Readable.from([result]), undefined, bytes.length);
      assert.equal(verified.success, true, verified.code); assert.equal(verified.content_verified, true); assert.equal(verified.termination_confirmed, true);
      // A decoder must reject an invalid result even when a producer says exit 0.
      const corrupted = await verifier.verifyVideo(payload, Readable.from([bytes]), Readable.from([Buffer.from('not-matroska')]), undefined, bytes.length);
      assert.equal(corrupted.success, false); assert.equal(corrupted.termination_confirmed, true);
      cases.push({ scale, audio, source_bytes: bytes.length, output_bytes: result.length,
        output_sha256: crypto.createHash('sha256').update(result).digest('hex'), independent_cpu_verifier: 'passed', corrupt_result_rejected: true });
    }
    if (audio) coordinator = await coordinatorSmoke(config, bytes);
  }
  console.log(JSON.stringify({ image_id: EXPERIMENT_IMAGE, state: 'passed', scope: 'synthetic protocol and independent CPU verifier only; no production activation', cases, coordinator }, null, 2));
}

main().catch(error => { console.error(error); process.exitCode = 1; });

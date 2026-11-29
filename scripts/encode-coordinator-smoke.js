'use strict';
// Explicit isolated operator smoke. Never reads/writes the running relay config.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { createEncodeRoutes, ENCODE_PREFIX: prefix } = require('../src/encode-coordinator-routes');
const { createRenderUploadRoutes } = require('../src/render-upload-routes');
const { RenderStorageBudget } = require('../src/render-storage-budget');
const { JobManager } = require('../src/job-manager');
const [dockerExecutable, imageId] = process.argv.slice(2);
if (!path.isAbsolute(dockerExecutable || '') || !/^sha256:[a-f0-9]{64}$/.test(imageId || '')) throw new Error('Usage: node scripts/encode-coordinator-smoke.js ABSOLUTE_DOCKER_PATH sha256:VALIDATED_IMAGE_ID');
const host = process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function cli(args, max = 1024 ** 2) {
  return new Promise((resolve, reject) => {
    const child = spawn(dockerExecutable, ['--host', host, ...args], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = []; let count = 0;
    const timer = setTimeout(() => child.kill(), 120000);
    child.stdout.on('data', chunk => { count += chunk.length; if (count > max) child.kill(); else chunks.push(chunk); });
    child.stderr.on('data', () => {}); child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); if (code === 0 && count <= max) resolve(Buffer.concat(chunks)); else reject(new Error('Isolated Docker fixture operation failed')); });
  });
}
(async () => {
  const fixtureName = `relay-encode-http-fixture-${crypto.randomUUID()}`;
  let fixture;
  try {
    fixture = await cli(['run', '--name', fixtureName, '--pull', 'never', '--runtime', 'runc', '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--memory', '512m', '--memory-swap', '512m', '--cpus', '2', '--pids-limit', '64', '--env', 'NVIDIA_VISIBLE_DEVICES=void', '--entrypoint', '/usr/bin/ffmpeg', imageId, '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=256x256:rate=30:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1']);
  } finally { await cli(['container', 'rm', '--force', fixtureName]).catch(() => {}); }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'encode-coordinator-smoke-'));
  const origin = 'http://127.0.0.1:8787', token = crypto.randomBytes(32).toString('hex');
  const security = { normalizeOrigin: value => value, getPairing: () => true, validateBridgeToken: (value, secret) => value === origin && secret === token };
  const requirePairing = (req, res) => { if (security.validateBridgeToken(req.headers.origin, req.headers['x-alorbach-bridge-token'])) return origin; res.writeHead(403); res.end('{}'); return null; };
  const storageBudget = new RenderStorageBudget({ maxTotalBytes: 2 * 1024 ** 3 });
  const uploads = createRenderUploadRoutes({ config: { enabled: true, root: path.join(root, 'uploads'), privateRootConfirmed: true }, security, requirePairing, storageBudget });
  const routes = createEncodeRoutes({ config: { enabled: true, dockerExecutable, imageId, timeoutMs: 120000,
    artifactRoot: path.join(root, 'artifacts'), artifactPrivateRootConfirmed: true,
    validationEvidence: { image_id: imageId, nvenc_encode_verified: true, independent_video_verifier_verified: true } }, jobManager: new JobManager(), security, requirePairing, uploads: uploads.blenderUploads, storageBudget });
  storageBudget.initializeWith(() => Promise.all([uploads.initializeStorage(), routes.initializeStorage()]));
  const server = http.createServer(async (req, res) => {
    try { const url = new URL(req.url, 'http://localhost'); if (await uploads.handle(req, res, url)) return; if (await routes.handle(req, res, url)) return; res.writeHead(404); res.end('{}'); }
    catch { res.destroy(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  function call(target, body, method = 'POST', headers = {}) {
    const bytes = Buffer.isBuffer(body) ? body : body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: target, method, headers: {
        Origin: origin, 'X-Alorbach-Bridge-Token': token, 'Content-Type': 'application/json', 'Content-Length': bytes.length, ...headers } }, res => {
        const parts = []; res.on('data', chunk => parts.push(chunk)); res.on('error', reject);
        res.on('end', () => { const bytes = Buffer.concat(parts); resolve({ status: res.statusCode, body: res.headers['content-type'] === 'video/mp4' ? bytes : JSON.parse(bytes.toString() || '{}') }); });
      }); req.on('error', reject); req.end(bytes);
    });
  }
  let safeToDelete = false;
  try {
    const created = await call('/v1/relay/render/uploads', { total_bytes: fixture.length, chunk_bytes: fixture.length, sha256: sha(fixture) });
    assert.equal(created.status, 201);
    const upload = '/v1/relay/render/uploads/' + created.body.upload.id;
    assert.equal((await call(upload + '/chunks/0', fixture, 'PUT', { 'Content-Type': 'application/octet-stream', 'X-Upload-SHA256': sha(fixture) })).status, 200);
    assert.equal((await call(upload + '/complete')).status, 200);
    for (const preset of ['h264-nvenc', 'hevc-nvenc']) {
      const body = { request_id: preset, payload: { upload_id: created.body.upload.id, source_mime_type: 'video/mp4', width: 256, duration_seconds: 1, preset } };
      const accepted = await call(prefix, body); assert.equal(accepted.status, 202, JSON.stringify(accepted));
      assert.equal((await call(prefix, body)).body.job.id, accepted.body.job.id);
      let job;
      const deadline = Date.now() + 180000;
      do {
        await new Promise(resolve => setTimeout(resolve, 100));
        job = (await call(accepted.body.job.status_url, undefined, 'GET')).body.job;
        if (Date.now() > deadline) throw new Error('HTTP smoke job exceeded deadline');
      } while (['queued', 'running', 'preparing'].includes(job.status));
      assert.equal(job.status, 'completed', JSON.stringify(job));
      assert.equal(job.termination_confirmed, true);
      const downloaded = await call(job.artifacts[0].url, undefined, 'GET');
      assert.equal(downloaded.status, 200); assert.equal(sha(downloaded.body), job.artifacts[0].sha256);
      assert.equal(downloaded.body.length, job.artifacts[0].size_bytes);
      console.log(`${preset}: real HTTP 202, idempotent replay, NVENC, independent streamed verification, atomic artifact download passed (${downloaded.body.length} bytes)`);
    }
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await routes.close(); await uploads.close(); safeToDelete = true;
    const temporaryRoot = path.resolve(os.tmpdir()), resolved = path.resolve(root);
    if (safeToDelete && path.dirname(resolved) === temporaryRoot && path.basename(resolved).startsWith('encode-coordinator-smoke-')) await fs.rm(resolved, { recursive: true, force: true });
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });

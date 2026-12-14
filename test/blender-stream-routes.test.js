'use strict';
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough, Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { spawn, spawnSync } = require('child_process');
const { createServer } = require('../src/server');
const { createBlenderRoutes, blenderConfigFromEnv } = require('../src/render-blender-routes');
const { RenderArtifactStore } = require('../src/render-artifact-store');
const { JobManager } = require('../src/job-manager');
const { png, zip } = require('./blender-stream-fixture');
const { validateStreamSettings } = require('../src/render-blender-sandbox');
const { validateArtifact } = require('../src/render-blender-integrity');
const origin = 'http://127.0.0.1:8787';
const real = process.env.RELAY_BLENDER_STREAM_E2E === '1';
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let stdinBytes = 0, starts = 0, removes = 0, failRender = false;
const optixImage = 'sha256:' + 'b'.repeat(64);
const { optixImageId, optixVerified } = blenderConfigFromEnv({ AI_MODEL_RELAY_BLENDER_OPTIX_IMAGE: optixImage, AI_MODEL_RELAY_BLENDER_OPTIX_VERIFIED: '1' });
const mockOptixContainers = new Set();
const mockPng = png(1080, 1920);
const mockZip = zip(Array.from({ length: 300 }, (_, index) => ({ name: `frame-${String(index + 1).padStart(6, '0')}.png`, bytes: mockPng })));
function mockSpawn(executable, args) {
  args = args.slice(2);
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => { child.stdout.destroy(); child.stdin.destroy(); setImmediate(() => child.emit('close', -1)); };
  child.stdin.on('data', bytes => { stdinBytes += bytes.length; });
  setImmediate(async () => {
    const end = data => { child.stdout.end(data); child.emit('close', 0); };
    if (args[1] === 'create') {
      assert.ok(args.includes('--network') && args.includes('none') && args.includes('--read-only'));
      assert.ok(!args.includes('--mount') && !args.includes('--volume'));
      const settings = JSON.parse(args.find(arg => arg.startsWith('RELAY_STREAM_SETTINGS=')).slice('RELAY_STREAM_SETTINGS='.length));
      assert.strictEqual(args.includes(optixImage), settings.backend === 'optix');
      if (settings.backend === 'optix') mockOptixContainers.add(args[args.indexOf('--name') + 1]);
      end('a'.repeat(64));
    } else if (args[1] === 'start') {
      starts++;
      await new Promise(resolve => child.stdin.on('end', resolve));
      if (failRender) { child.stdout.end(); child.emit('close', 1); return; }
      if (mockOptixContainers.has(args.at(-1))) {
        child.stderr.end('relay-blender-render-v1 backend optix\nrelay-blender-render-v1 start\nrelay-blender-render-v1 frame 1 5 5\n');
        end(zip([{ name: 'frame-000001.png', bytes: png(64, 64) }]));
        return;
      }
      // Output substantially larger than a pipe buffer, emitted incrementally.
      for (let offset = 0; offset < mockZip.length; offset += 65536) if (!child.stdout.write(mockZip.subarray(offset, offset + 65536))) await new Promise(resolve => child.stdout.once('drain', resolve));
      end();
    } else if (args[1] === 'inspect') end(JSON.stringify({ Running: false, Status: 'exited', ExitCode: 0, OOMKilled: false }));
    else if (args[1] === 'rm') { removes++; mockOptixContainers.delete(args.at(-1)); end(args.at(-1)); }
    else throw new Error('Unexpected Docker operation');
  });
  return child;
}
(async () => {
  const originalArtifactOpen = RenderArtifactStore.open;
  let blenderStoreOptions;
  RenderArtifactStore.open = function (options) { blenderStoreOptions = options; return originalArtifactOpen.call(this, options); };
  const root = await fs.promises.mkdtemp(path.join(process.env.RELAY_STREAM_OUTPUT || os.tmpdir(), 'blender-stream-http-'));
  const names = [];
  const server = createServer({
    blenderSandbox: { enabled: true, labTrustedPythonOnly: true, dockerExecutable: real ? process.env.RELAY_SMOKE_DOCKER : process.execPath,
      imageId: real ? process.env.RELAY_SMOKE_IMAGE : 'sha256:' + 'a'.repeat(64), timeoutMs: real ? 3600000 : 5000,
      ...(!real ? { optixImageId, optixVerified } : {}),
      artifactRoot: path.join(root, 'artifacts'), artifactPrivateRootConfirmed: true,
      spawn: real ? (exe, args, options) => { if (args.includes('create')) names.push(args[args.indexOf('--name') + 1]); return spawn(exe, args, options); } : mockSpawn },
    renderUploads: { enabled: true, root: path.join(root, 'uploads'), privateRootConfirmed: true },
    security: { MAX_BODY_BYTES: 12 * 1024 * 1024, normalizeOrigin: v => v, isLocalAddress: () => true, getPairing: () => ({ token: 'owner' }), validateBridgeToken: (o, t) => o === origin && ['owner', 'other'].includes(t) },
    backends: {}, statusCache: {}, renderCapabilities: { snapshot: async () => ({}) }, backgroundRefresh: false });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  function call(url, body, method = 'POST', token = 'owner', headers = {}, destination) {
    return new Promise((resolve, reject) => {
      const data = Buffer.isBuffer(body) ? body : body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
      const req = http.request({ hostname: '127.0.0.1', port, path: url, method, headers: { Origin: origin, 'X-Alorbach-Bridge-Token': token, 'Content-Type': 'application/json', 'Content-Length': data.length, ...headers } }, res => {
        if (destination && res.statusCode === 200) pipeline(res, fs.createWriteStream(destination, { flags: 'wx' })).then(() => resolve({ status: 200, headers: res.headers }), reject);
        else { const parts = []; res.on('data', b => parts.push(b)); res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(parts)), headers: res.headers }); } catch (e) { reject(e); } }); }
      });
      req.on('error', reject); req.end(data);
    });
  }
  async function upload(bytes) {
    const created = await call('/v1/relay/render/uploads', { total_bytes: bytes.length, chunk_bytes: Math.min(bytes.length, 1024 * 1024), sha256: hash(bytes) });
    assert.strictEqual(created.status, 201, JSON.stringify(created));
    const url = '/v1/relay/render/uploads/' + created.body.upload.id;
    for (let offset = 0, index = 0; offset < bytes.length; offset += 1024 * 1024, index++) {
      const chunk = bytes.subarray(offset, offset + 1024 * 1024);
      assert.strictEqual((await call(url + '/chunks/' + index, chunk, 'PUT', 'owner', { 'Content-Type': 'application/octet-stream', 'X-Upload-SHA256': hash(chunk) })).status, 200);
    }
    assert.strictEqual((await call(url + '/complete')).status, 200);
    return created.body.upload.id;
  }
  const prefix = '/v1/relay/jobs/render/blender';
  try {
    if (!real) {
      const capabilities = await call('/v1/relay/render/capabilities', undefined, 'GET');
      assert.strictEqual(capabilities.status, 200);
      assert.strictEqual(capabilities.body.blender_sandbox.optix, 'operator_verified');
    }
    const fraud = real && ['1', 'mp4'].includes(process.env.RELAY_STREAM_FRAUD);
    const fraudMp4 = process.env.RELAY_STREAM_FRAUD === 'mp4';
    const script = fraud ? Buffer.from(fraudMp4 ? "import os\nos.write(3,bytes.fromhex('000000106674797069736f6d30303030000000086d6f6f76000000146d646174000000000000000000000000'))\nos._exit(0)\n" : "import os\nos.write(3,b'forged fd3 artifact bytes')\nos._exit(0)\n") : real ? fs.readFileSync(process.env.RELAY_STREAM_BLEND_INPUT || path.join(__dirname, '../sandbox/blender/synthetic-scene.py')) : Buffer.alloc(2 * 1024 * 1024, 32);
    const uploadId = await upload(script);
    const settings = { upload_id: uploadId, input_type: process.env.RELAY_STREAM_BLEND_INPUT ? 'blend' : 'python', width: 1080, height: 1920, frame_start: 2, frame_end: real ? Number(process.env.RELAY_STREAM_FRAMES || 3) + 1 : 301, frame_step: 1, fps: 30, samples: 1, output_format: fraudMp4 ? 'mp4' : real ? process.env.RELAY_STREAM_OUTPUT_FORMAT || 'both' : 'png_zip' };
    assert.ok(validateStreamSettings(settings));
    for (const bad of [{ frame_end: 302 }, { width: 4000 }, { output_format: 'mp4', width: 1081 }, { input_type: 'exe' }, { paths: ['/etc'] }]) assert.strictEqual(validateStreamSettings({ ...settings, ...bad }), null);
    assert.strictEqual((await call(prefix, { request_id: 'wrong-owner', payload: settings }, 'POST', 'other')).status, 404);
    if (!real) {
      let release;
      const blocker = server.jobManager.run({ type: 'images', provider: 'local-image' }, () => new Promise(resolve => { release = () => resolve({ success: true }); }));
      await wait(5);
      for (let i = 0; i < 4; i++) {
        const queued = await call(prefix, { request_id: 'cancel-' + i, payload: i === 0 ? { ...settings, backend: 'optix' } : settings });
        assert.strictEqual(queued.status, 202, JSON.stringify(queued));
        assert.strictEqual(queued.body.job.status, 'queued');
        const cancelled = await call(queued.body.job.cancel_url);
        assert.strictEqual(cancelled.body.job.status, 'cancelled');
        assert.strictEqual((await fs.promises.readdir(path.join(root, 'artifacts'))).filter(n => !n.startsWith('.')).length, 0, 'Queued cancellation releases output reservation');
      }
      release(); await blocker;
      failRender = true;
      for (let i = 0; i < 3; i++) {
        const failed = await call(prefix, { request_id: 'failure-' + i, payload: settings });
        assert.strictEqual(failed.status, 202, JSON.stringify(failed));
        let failedJob;
        do { await wait(10); failedJob = (await call(failed.body.job.status_url, undefined, 'GET')).body.job; } while (!['failed', 'quarantined'].includes(failedJob.status));
        assert.strictEqual(failedJob.status, 'failed');
        assert.strictEqual(failedJob.termination_confirmed, true);
        // Terminal status may be sampled just before asynchronous store removal.
        for (let n = 0; n < 50 && (await fs.promises.readdir(path.join(root, 'artifacts'))).filter(name => !name.startsWith('.')).length; n++) await wait(10);
        assert.strictEqual((await fs.promises.readdir(path.join(root, 'artifacts'))).filter(name => !name.startsWith('.')).length, 0);
      }
      failRender = false; stdinBytes = 0; starts = 0; removes = 0;
    }
    const posted = await call(prefix, { request_id: 'stream', payload: settings });
    assert.equal(blenderStoreOptions.maxWorkspaces, 512);
    assert.equal(blenderStoreOptions.maxOwnerWorkspaces, 128);
    assert.strictEqual(posted.status, 202, JSON.stringify(posted));
    assert.strictEqual(posted.body.job.requested_backend, 'cuda');
    assert.strictEqual(posted.body.job.progress.total_frames, Math.floor((settings.frame_end - settings.frame_start) / settings.frame_step) + 1);
    if (settings.output_format !== 'png_zip') assert.strictEqual(posted.body.job.progress.percent, null);
    const replay = await call(prefix, { request_id: 'stream', payload: settings });
    assert.strictEqual(replay.body.job.id, posted.body.job.id);
    assert.strictEqual((await call('/v1/relay/render/uploads/' + uploadId, undefined, 'DELETE')).status, 409);
    const started = Date.now();
    let job;
    for (;;) {
      job = (await call(posted.body.job.status_url, undefined, 'GET')).body.job;
      if (['completed', 'failed', 'cancelled', 'quarantined'].includes(job.status)) break;
      if (Date.now() - started > (real ? 3600000 : 60000)) {
        throw new Error(`HTTP stream render timeout with last status ${job.status}`);
      }
      await wait(real ? 1000 : 10);
    }
    if (fraud) {
      assert.strictEqual(job.status, 'failed', JSON.stringify(job)); assert.strictEqual(job.termination_confirmed, true); assert.deepStrictEqual(job.artifacts, []);
      for (const name of names) {
        const absence = spawnSync(process.env.RELAY_SMOKE_DOCKER, ['container', 'inspect', name], { encoding: 'utf8', windowsHide: true });
        assert.notStrictEqual(absence.status, 0); assert.match(absence.stderr, /No such (object|container)/i);
      }
      console.log(`Real Python fd3 ${fraudMp4 ? 'MP4' : 'ZIP'} forgery with exit(0) rejected; no artifact published; all containers independently absent.`);
      return;
    }
    assert.strictEqual(job.status, 'completed', JSON.stringify(job));
    assert.strictEqual(job.worker_backend, 'cuda');
    assert.deepStrictEqual(job.progress, { frames_rendered: job.progress.total_frames, total_frames: job.progress.total_frames, percent: 100 });
    assert.strictEqual(job.termination_confirmed, true);
    assert.strictEqual((await call(job.artifacts[0].url, undefined, 'GET', 'other')).status, 404);
    const destination = path.join(root, settings.output_format === 'mp4' ? 'render.mp4' : 'render.zip');
    const download = await call(job.artifacts[0].url, undefined, 'GET', 'owner', {}, destination);
    assert.strictEqual(download.status, 200);
    const stat = await fs.promises.stat(destination);
    assert.strictEqual(stat.size, job.artifacts[0].size_bytes);
    assert.match(download.headers['content-disposition'], /attachment/);
    if (!real) {
      const archive = await fs.promises.readFile(destination);
      await validateArtifact(Readable.from([archive]), settings);
      let position = 0;
      for (let frame = 0; frame < 300; frame++) {
        const length = archive.readUInt16LE(position + 26), extra = archive.readUInt16LE(position + 28);
        position += 30 + length + extra;
        assert.deepStrictEqual(archive.subarray(position, position + mockPng.length), mockPng);
        position += mockPng.length + 24;
      }
      assert.strictEqual(archive.readUInt32LE(position), 0x02014b50);
      assert.strictEqual(stdinBytes, script.length + 8); assert.strictEqual(starts, 1); assert.strictEqual(removes, 1);
    }
    else {
      if (settings.output_format === 'mp4') {
        const probe = spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,nb_read_frames,r_frame_rate', '-of', 'json', destination], { encoding: 'utf8', windowsHide: true });
        assert.strictEqual(probe.status, 0, probe.stderr);
        const video = JSON.parse(probe.stdout).streams[0];
        assert.strictEqual(video.width, 1080); assert.strictEqual(video.height, 1920); assert.strictEqual(video.r_frame_rate, '30/1'); assert.strictEqual(Number(video.nb_read_frames), settings.frame_end - settings.frame_start + 1);
        console.log('Direct MP4 resolution, frame count and fps independently verified.');
      } else {
        const verify = spawnSync('python', ['-c', "import zipfile,sys,struct; z=zipfile.ZipFile(sys.argv[1]); names=z.namelist(); frames=[n for n in names if n.endswith('.png')]; assert len(frames)==int(sys.argv[2]); assert ('animation.mp4' in names)==(sys.argv[3]=='both'); assert z.testzip() is None; assert all(struct.unpack('>II',z.open(n).read(24)[16:24])==(1080,1920) for n in frames); print('ZIP CRCs, PNG dimensions, frame count and requested MP4 presence verified')", destination, String(settings.frame_end - settings.frame_start + 1), settings.output_format], { encoding: 'utf8' });
        assert.strictEqual(verify.status, 0, verify.stderr); console.log(verify.stdout.trim());
      }
      for (const name of names) {
        const absence = spawnSync(process.env.RELAY_SMOKE_DOCKER, ['container', 'inspect', name], { encoding: 'utf8', windowsHide: true });
        assert.notStrictEqual(absence.status, 0); assert.match(absence.stderr, /No such (object|container)/i);
      }
    }
    if (!real) {
      const optixSettings = { ...settings, backend: 'optix', frame_end: settings.frame_start, width: 64, height: 64 };
      assert.strictEqual((await call(prefix, { request_id: 'stream', payload: { ...settings, backend: 'optix' } })).status, 409);
      assert.strictEqual((await call(prefix, { request_id: 'inline-optix', payload: { script: 'pass', backend: 'optix' } })).status, 400);
      const optix = await call(prefix, { request_id: 'stream-optix', payload: optixSettings });
      assert.strictEqual(optix.status, 202, JSON.stringify(optix));
      assert.strictEqual(optix.body.job.requested_backend, 'optix');
      assert.strictEqual(optix.body.job.worker_backend, undefined);
      let rendered;
      for (let attempt = 0; attempt < 200; attempt++) {
        rendered = (await call(optix.body.job.status_url, undefined, 'GET')).body.job;
        if (['completed', 'failed', 'cancelled', 'quarantined'].includes(rendered.status)) break;
        await wait(10);
      }
      assert.strictEqual(rendered.status, 'completed', JSON.stringify(rendered));
      assert.strictEqual(rendered.worker_backend, 'optix');
      assert.strictEqual(rendered.backend, undefined);
      assert.strictEqual(rendered.termination_confirmed, true);
      assert.strictEqual(rendered.artifacts.length, 1);
    }
    assert.strictEqual((await call('/v1/relay/render/uploads/' + uploadId, undefined, 'DELETE')).status, 200);
    console.log(JSON.stringify({ mode: real ? 'CUDA HTTP streaming' : 'mock streaming', input_type: settings.input_type, output_format: settings.output_format, frames: settings.frame_end - settings.frame_start + 1, width: 1080, height: 1920, fps: settings.fps, samples: settings.samples, elapsed_ms: Date.now() - started, size_bytes: stat.size, output: destination, containers_removed: true }));
  } finally {
    RenderArtifactStore.open = originalArtifactOpen;
    await server.prepareShutdown(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    if (!real) await fs.promises.rm(root, { recursive: true, force: true });
  }
  if (!real) {
    let enter, unblock;
    const entered = new Promise(resolve => { enter = resolve; });
    const gate = new Promise(resolve => { unblock = resolve; });
    let pins = 0;
    const concurrentRoutes = createBlenderRoutes({ config: { enabled: true, labTrustedPythonOnly: true, dockerExecutable: process.execPath, imageId: 'sha256:' + 'a'.repeat(64), artifactRoot: root, artifactPrivateRootConfirmed: true }, jobManager: new JobManager(), security: {}, requirePairing: () => origin,
      uploads: { pin: async () => { pins++; enter(); await gate; throw Object.assign(new Error('Missing upload'), { code: 'NOT_FOUND' }); } } });
    const retryBytes = Buffer.from(JSON.stringify({ request_id: 'failed-concurrent-retry', payload: { upload_id: crypto.randomUUID(), input_type: 'python' } }));
    const statuses = [];
    const makeRequest = () => ({ url: prefix, method: 'POST', headers: { origin, 'x-alorbach-bridge-token': 'owner', 'content-type': 'application/json', 'content-length': String(retryBytes.length) }, async *[Symbol.asyncIterator]() { yield retryBytes; } });
    const makeResponse = index => ({ setHeader() {}, writeHead(code) { statuses[index] = code; }, end() {} });
    const optixRequest = JSON.parse(retryBytes);
    optixRequest.payload.backend = 'optix';
    const optixBytes = Buffer.from(JSON.stringify(optixRequest));
    const blocked = makeRequest();
    blocked.headers['content-length'] = String(optixBytes.length);
    blocked[Symbol.asyncIterator] = async function* () { yield optixBytes; };
    let blockedStatus, blockedBody;
    await concurrentRoutes.handle(blocked, { setHeader() {}, writeHead(code) { blockedStatus = code; }, end(body) { blockedBody = JSON.parse(body); } }, new URL(prefix, origin));
    assert.strictEqual(blockedStatus, 503);
    assert.strictEqual(blockedBody.code, 'blender_optix_unavailable');
    assert.strictEqual(concurrentRoutes.availability().optix, 'unavailable');
    assert.strictEqual(pins, 0);
    const first = concurrentRoutes.handle(makeRequest(), makeResponse(0), new URL(prefix, origin));
    await entered;
    const second = concurrentRoutes.handle(makeRequest(), makeResponse(1), new URL(prefix, origin));
    await wait(10); assert.strictEqual(statuses[1], undefined, 'Replay waits for original admission');
    unblock(); await Promise.all([first, second]);
    assert.deepStrictEqual(statuses, [404, 404]); assert.strictEqual(pins, 1);
    await concurrentRoutes.close();
    console.log('Concurrent retry waits for preparation and preserves admission failure without a phantom 202.');
    const routes = createBlenderRoutes({ config: { enabled: true, labTrustedPythonOnly: true, dockerExecutable: process.execPath, imageId: 'sha256:' + 'a'.repeat(64), artifactRoot: root, artifactPrivateRootConfirmed: true }, jobManager: new JobManager(), security: {}, requirePairing: () => origin,
      uploads: { pin: async () => ({ sizeBytes: 256 * 1024 ** 2 + 1, release: async () => { throw new Error('lease storage failure'); } }) } });
    const bytes = Buffer.from(JSON.stringify({ request_id: 'cleanup-rejection', payload: { upload_id: crypto.randomUUID(), input_type: 'python' } }));
    let status;
    const response = { setHeader() {}, writeHead(code) { status = code; }, end() {} };
    const request = { url: prefix, method: 'POST', headers: { origin, 'x-alorbach-bridge-token': 'owner', 'content-type': 'application/json', 'content-length': String(bytes.length) }, async *[Symbol.asyncIterator]() { yield bytes; } };
    await routes.handle(request, response, new URL(prefix, origin));
    assert.strictEqual(status, 413);
    await assert.rejects(Promise.race([routes.close(), wait(500).then(() => { throw new Error('shutdown deadlock'); })]), /storage lease cleanup is unconfirmed/);
    console.log('Preparation cleanup failure rejects shutdown readiness without deadlocking.');
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

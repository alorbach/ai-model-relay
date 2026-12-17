'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { JobManager } = require('../src/job-manager');
const { createGlVideoRoutes } = require('../src/render-gl-video-routes');
const { RenderStorageBudget } = require('../src/render-storage-budget');

const prefix = '/v1/relay/jobs/render/gl-video';
const origin = 'https://render.example';
const otherOrigin = 'https://other.example';
const uploadId = randomUUID();
const payload = { upload_id: uploadId, entrypoint: 'project/scene.py', width: 1920, height: 1080, fps: 30, duration_sec: 1 };
const input = Buffer.from('fake uploaded ZIP bytes');
const output = Buffer.from('0123456789');
const renderer = 'NVIDIA test renderer';

async function setup(t, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-gl-video-routes-'));
  let token = 'first-pairing';
  let pins = 0;
  let opens = 0;
  let releases = 0;
  const security = {
    normalizeOrigin(value) { try { return new URL(value).origin; } catch { return ''; } },
    getPairing: value => [origin, otherOrigin].includes(value),
  };
  const requirePairing = (req, res) => {
    if (security.getPairing(req.headers.origin) && req.headers['x-alorbach-bridge-token'] === token) return req.headers.origin;
    res.writeHead(403);
    res.end();
    return null;
  };
  const uploads = {
    async pin(lease) {
      assert.equal(lease.origin, origin);
      assert.equal(lease.token, token);
      if (lease.id !== uploadId) throw Object.assign(new Error('missing upload'), { code: 'NOT_FOUND' });
      pins++;
      return {
        sizeBytes: input.length,
        async open() { opens++; return Readable.from([input]); },
        async release() { releases++; },
      };
    },
  };
  const sandbox = {
    availability: () => ({ operational: true, quarantined: false }),
    async runStream(settings, session, source, target, progress) {
      const chunks = [];
      for await (const chunk of source) chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks), input);
      assert.equal(settings.timeout_sec, 3600);
      progress({ progress: 0.5, fps: 22, gpu_renderer: renderer });
      target.write(output);
      if (settings.params.fail) {
        const diagnostic = settings.params.large_log ? 'é'.repeat(512) : 'diagnostic';
        const log_tail = ['drop-overflow', ...Array(199).fill(diagnostic), 'scene failed\u0000'];
        return { success: false, code: 'gl_video_render_failed', termination_confirmed: true, log_tail };
      }
      if (settings.params.cancel) {
        if (!session.signal.aborted) await once(session.signal, 'abort');
        return { success: false, code: 'gl_video_cancelled', termination_confirmed: true };
      }
      return { success: true, termination_confirmed: true, gpu_renderer: renderer,
        benchmark: 'render_ms=12 total_ms=15', project_benchmark: 'frames=30 effective_fps=20.00' };
    },
  };
  const jobManager = new JobManager({ maxConcurrent: 4 });
  const storageBudget = new RenderStorageBudget();
  const routes = createGlVideoRoutes({ config: { enabled: true, artifactRoot: root, artifactPrivateRootConfirmed: true, ...overrides },
    sandbox, jobManager, uploads, storageBudget, security, requirePairing });
  storageBudget.initializeWith(() => routes.initializeStorage());
  const server = http.createServer((req, res) => {
    routes.handle(req, res, new URL(req.url, 'http://localhost')).then(handled => {
      if (!handled) { res.writeHead(404); res.end(); }
    }).catch(error => res.destroy(error));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    try { await routes.close(); }
    finally {
      await new Promise(resolve => server.close(resolve));
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  function request(method, uri, data, headers = {}) {
    const body = data === undefined ? undefined : Buffer.from(JSON.stringify(data));
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port, method, path: uri,
        headers: { Origin: origin, 'X-Alorbach-Bridge-Token': token,
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}), ...headers } }, res => {
        const parts = [];
        res.on('data', bytes => parts.push(bytes));
        res.on('error', reject);
        res.on('end', () => {
          const bytes = Buffer.concat(parts);
          const json = res.headers['content-type'] === 'application/json' && bytes.length ? JSON.parse(bytes.toString()) : undefined;
          resolve({ status: res.statusCode, headers: res.headers, bytes, json });
        });
      });
      req.on('error', reject);
      req.end(body);
    });
  }
  const submit = (request_id, patch) => request('POST', prefix, { request_id, payload: { ...payload, ...patch } });
  async function waitForStatus(job, status, predicate = () => true) {
    for (let attempt = 0; attempt < 160; attempt++) {
      const result = await request('GET', job.status_url);
      assert.equal(result.status, 200);
      if (result.json.job.status === status && predicate(result.json.job)) return result.json.job;
      await delay(25);
    }
    assert.fail(`Job did not reach ${status}`);
  }
  return { routes, jobManager, storageBudget, root, request, submit, waitForStatus,
    counts: () => ({ pins, opens, releases }), setToken(value) { token = value; } };
}

test('GL quota counts charged bytes per pairing and release leaves idempotency intact', async t => {
  const app = await setup(t);
  const quota = async (site = origin) => (await app.routes.capabilities(site, 'first-pairing')).artifact_quota;
  const initial = await quota();
  assert.equal(initial.total.max_count, 512);
  assert.equal(initial.bot.max_count, 128);
  assert.equal(initial.total.max_bytes, 64 * 1024 ** 3);
  assert.equal(initial.bot.max_bytes, 32 * 1024 ** 3);
  const job = await app.waitForStatus((await app.submit('release')).json.job, 'completed');
  const used = await quota();
  assert.equal(used.bot.used_count, 1);
  assert.equal(used.total.used_bytes, used.bot.used_bytes);
  assert.ok(used.bot.used_bytes > output.length);
  assert.equal((await quota(otherOrigin)).bot.used_bytes, 0);
  const url = job.status_url + '/artifacts';
  assert.equal((await app.request('DELETE', url, undefined, { Origin: otherOrigin })).status, 404);
  app.setToken('rotated');
  assert.equal((await app.request('DELETE', url)).status, 404);
  app.setToken('first-pairing');
  assert.equal((await app.request('DELETE', url, {})).status, 400);
  const released = await app.request('DELETE', url);
  assert.equal(released.status, 200);
  assert.equal(released.json.released_bytes, used.bot.used_bytes);
  assert.deepEqual(await quota(), initial);
  assert.equal((await app.request('DELETE', url)).json.released_bytes, 0);
  assert.equal((await app.request('GET', job.artifacts[0].url)).status, 404);
  const replay = (await app.submit('release')).json.job;
  assert.equal(replay.id, job.id);
  assert.equal(replay.artifacts_deleted, true);
  assert.deepEqual(replay.artifacts, []);
});

test('shared budget failure reports the actual requesting quota and required reservation', async t => {
  const app = await setup(t);
  app.storageBudget.getMaximum = () => 2048;
  const failed = await app.waitForStatus((await app.submit('over')).json.job, 'failed');
  assert.equal(failed.code, 'gl_video_artifact_quota');
  assert.match(failed.message, /shared storage 0\/2048 bytes/);
  assert.equal(failed.artifact_quota.bot.used_count, 0);
  assert.ok(failed.required_bytes > 20 * 1024 ** 3);
  assert.deepEqual(failed.log_tail, [failed.message]);
});

test('GL video requires its private storage and explicit enablement', async t => {
  const disabled = await setup(t, { enabled: false });
  assert.equal(disabled.routes.availability().enabled, false);
  assert.equal(disabled.routes.availability().operational, false);
  assert.equal((await disabled.submit('disabled')).status, 503);
  assert.deepEqual(disabled.counts(), { pins: 0, opens: 0, releases: 0 });
  const unattested = await setup(t, { artifactPrivateRootConfirmed: false });
  assert.equal(unattested.routes.availability().configured, false);
  assert.equal((await unattested.submit('private-root-missing')).status, 503);
  assert.deepEqual(await fs.readdir(unattested.root), []);
});

test('native WGL exposes only its supported format and rejects invalid jobs before pinning', async t => {
  const app = await setup(t, { backend: 'wgl' });
  const cap = app.routes.availability();
  assert.equal(cap.backend, 'wgl');
  assert.equal(cap.shader, 'ambient-v1');
  assert.deepEqual(cap.streaming.output_formats, ['mp4']);
  assert.equal(cap.streaming.max_duration_sec, 600);
  assert.equal(cap.streaming.max_input_bytes, 512 * 1024 ** 2);
  assert.equal(cap.gl_video_plan_version, 2);
  assert.equal(cap.audio_channels_max, 2);
  assert.equal(cap.audio_bitrate_max, '512k');
  assert.equal(cap.audio_copy, true);
  assert.equal(cap.textures_max, 8);
  assert.equal(cap.texture_size_max, 8192);
  assert.equal(cap.texture_array_layers_max, 0);
  assert.equal(cap.frame_data_floats, 16);
  assert.equal(cap.color_tags, true);
  for (const patch of [{ duration_sec: 601 }, { duration_sec: 0.001 }, { output_format: 'segments_zip' }]) {
    assert.equal((await app.submit(randomUUID(), patch)).status, 400);
  }
  assert.equal(app.counts().pins, 0);
});

test('only WGL accepts v2 options and binds them to the request ID', async t => {
  const app = await setup(t, { backend: 'wgl' });
  const egl = await setup(t);
  const options = { plan_version: 2, audio_bitrate: '320k', video_codec: 'hevc',
    color_primaries: 'bt2020', color_trc: 'bt709', colorspace: 'bt2020nc', color_range: 'tv' };
  assert.equal((await egl.submit('egl', options)).status, 400);
  for (const patch of [{ plan_version: '2' }, { plan_version: 3 }, { audio_bitrate: '513k' },
    { audio_bitrate: '63k' }, { video_codec: 'libx264' }, { color_range: 'unknown' },
    { audio_copy: true }, { plan_version: 2, audio_copy: true, params: { audio_file: '../song.opus' } },
    { plan_version: 2, audio_copy: true, audio_bitrate: '320k', params: { audio_file: 'song.m4a' } }]) {
    assert.equal((await app.submit(randomUUID(), patch)).status, 400);
  }
  assert.equal(app.counts().pins, 0);
  const response = await app.submit('v2', options);
  assert.equal(response.status, 202);
  assert.equal(response.json.job.plan_version, 2);
  assert.equal((await app.submit('v2', { ...options, audio_bitrate: '256k' })).status, 409);
});

test('custom shaders require operator opt-in, a safe path and their own idempotency identity', async t => {
  const shader = { fragment_shader: 'shaders/aurora.frag' };
  const disabled = await setup(t, { backend: 'wgl' });
  assert.equal((await disabled.submit('gated', shader)).status, 503);
  const egl = await setup(t, { allowProjectShaders: true });
  assert.equal((await egl.submit('egl', shader)).status, 400);
  const app = await setup(t, { backend: 'wgl', allowProjectShaders: true });
  assert.equal(app.routes.availability().project_shaders, true);
  assert.equal(app.routes.availability().post_fragment_shader, true);
  const post = { plan_version: 2, post_fragment_shader: 'bloom.frag' };
  assert.equal((await app.submit('no-primary', post)).status, 400);
  assert.equal((await app.submit('no-v2', { ...shader, post_fragment_shader: 'bloom.frag' })).status, 400);
  assert.equal((await app.submit('unsafe', { ...shader, ...post, post_fragment_shader: '../b.frag' })).status, 400);
  for (const file of ['../test.frag', 'a//file.glsl', '/x.frag', 'C:/test.frag', 'a\\b.frag', null, 'test.py']) {
    assert.equal((await app.submit('invalid', { fragment_shader: file })).status, 400);
  }
  assert.equal(app.counts().pins, 0);
  const response = await app.submit('custom', shader);
  assert.equal(response.status, 202);
  assert.equal(response.json.job.shader, 'project');
  assert.equal(response.json.job.plan_version, 1);
  assert.equal((await app.submit('custom', { fragment_shader: 'b.glsl' })).status, 409);
  assert.equal((await app.submit('custom', {})).status, 409);
  await app.waitForStatus(response.json.job, 'completed');
  const twoPass = await app.submit('two-pass', { ...shader, ...post });
  assert.equal(twoPass.json.job.post_processing, true);
  assert.equal((await app.submit('two-pass', { ...shader, ...post, post_fragment_shader: 'other.frag' })).status, 409);
  await app.waitForStatus(twoPass.json.job, 'completed');
});

test('GL video shares the GPU lane, pins once, and streams whole and ranged artifacts', async t => {
  const app = await setup(t);
  let unblock;
  const blocked = new Promise(resolve => { unblock = resolve; });
  const occupying = app.jobManager.enqueue({ resource: 'gpu', type: 'render', model: 'test-blender' },
    async () => { await blocked; return { success: true, termination_confirmed: true }; });
  try {
    const preflight = await app.request('OPTIONS', prefix);
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers['access-control-allow-headers'], /Range/);
    assert.equal((await app.request('OPTIONS', prefix, undefined, { Origin: 'https://unpaired.example' })).status, 403);
    assert.equal((await app.submit('invalid-path', { entrypoint: '../scene.py' })).status, 400);
    assert.equal((await app.submit('oversize', { width: 3842 })).status, 400);
    assert.equal((await app.submit('missing-upload', { upload_id: randomUUID() })).status, 404);
    const attempts = await Promise.all([
      app.submit('render-1', { params: { b: 2, a: [1, { y: true, x: null }] } }),
      app.submit('render-1', { params: { a: [1, { x: null, y: true }], b: 2 }, output_format: 'mp4' }),
    ]);
    assert.deepEqual(attempts.map(result => result.status), [202, 202]);
    assert.equal(attempts.filter(result => result.json.replayed).length, 1);
    const submitted = attempts[0].json.job;
    assert.equal(submitted.status, 'queued');
    assert.equal((await app.request('DELETE', submitted.status_url + '/artifacts')).status, 409);
    assert.equal(submitted.id, attempts[1].json.job.id);
    assert.equal((await app.submit('render-1', { duration_sec: 2 })).status, 409);
    assert.equal((await app.request('GET', submitted.status_url, undefined, { Origin: otherOrigin })).status, 404);
    assert.equal((await app.request('GET', submitted.status_url, undefined, { 'X-Alorbach-Bridge-Token': 'wrong' })).status, 403);
    assert.deepEqual(app.counts(), { pins: 1, opens: 0, releases: 0 });
    const queued = await app.submit('queued-cancel');
    assert.equal(queued.status, 202);
    const cancelled = await app.request('POST', queued.json.job.cancel_url);
    assert.equal(cancelled.json.job.status, 'cancelled');
    assert.deepEqual(app.counts(), { pins: 2, opens: 0, releases: 1 });
    unblock();
    const rendered = await app.waitForStatus(submitted, 'completed');
    assert.equal(rendered.progress, 1);
    assert.equal(rendered.fps, 22);
    assert.equal(rendered.gpu_renderer, renderer);
    assert.equal(rendered.benchmark, 'render_ms=12 total_ms=15');
    assert.equal(rendered.project_benchmark, 'frames=30 effective_fps=20.00');
    assert.equal(rendered.termination_confirmed, true);
    assert.equal(rendered.artifacts.length, 1);
    assert.match(rendered.artifacts[0].sha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(app.counts(), { pins: 2, opens: 1, releases: 2 });
    assert.equal(app.storageBudget.total() < 1024, true, 'published output replaces the maximum reservation');
    const artifact = rendered.artifacts[0].url;
    const full = await app.request('GET', artifact);
    assert.equal(full.status, 200);
    assert.equal(full.headers['accept-ranges'], 'bytes');
    assert.equal(full.headers['content-type'], 'video/mp4');
    assert.deepEqual(full.bytes, output);
    for (const [range, slice, header] of [
      ['bytes=2-5', '2345', 'bytes 2-5/10'],
      ['bytes=9-999', '9', 'bytes 9-9/10'],
      ['bytes=4-', '456789', 'bytes 4-9/10'],
      ['bytes=-3', '789', 'bytes 7-9/10'],
      ['bytes=-999', '0123456789', 'bytes 0-9/10'],
    ]) {
      const partial = await app.request('GET', artifact, undefined, { Range: range, 'If-Range': full.headers.etag });
      assert.equal(partial.status, 206);
      assert.equal(partial.bytes.toString(), slice);
      assert.equal(partial.headers['content-range'], header);
      assert.equal(partial.headers['content-length'], String(slice.length));
    }
    for (const range of ['bytes=1-2,4-5', 'bytes=10-', 'bytes=5-3', 'bytes=-0', 'items=1-3']) {
      const rejected = await app.request('GET', artifact, undefined, { Range: range });
      assert.equal(rejected.status, 416);
      assert.equal(rejected.headers['content-range'], 'bytes */10');
    }
    assert.equal((await app.request('GET', artifact, undefined, { Range: 'bytes=2-5', 'If-Range': '"changed"' })).status, 200);
    app.setToken('rotated-pairing');
    assert.equal((await app.request('GET', artifact)).status, 404);
  } finally {
    unblock();
    await occupying.promise;
  }
});

test('cancellation and render failures never expose streamed partial output', async t => {
  const app = await setup(t);
  const enqueue = await app.submit('cancel', { params: { cancel: true } });
  assert.equal(enqueue.status, 202);
  const job = enqueue.json.job;
  await app.waitForStatus(job, 'running', status => status.gpu_renderer === renderer);
  const cancel = await app.request('POST', job.cancel_url);
  assert.equal(cancel.status, 200);
  assert.equal(cancel.json.cancel_requested, true);
  assert.deepEqual((await app.waitForStatus(job, 'cancelled')).artifacts, []);
  const failed = await app.submit('failed-render', { output_format: 'segments_zip', params: { fail: true } });
  assert.equal(failed.status, 202);
  const failedJob = await app.waitForStatus(failed.json.job, 'failed');
  assert.equal(failedJob.code, 'gl_video_render_failed');
  assert.equal(failedJob.log_tail.length, 200);
  assert.equal(failedJob.log_tail[0], 'diagnostic');
  assert.equal(failedJob.log_tail.at(-1), 'scene failed ');
  assert.deepEqual(failedJob.artifacts, []);
  assert.equal((await app.request('GET', failedJob.status_url + '/artifacts/result')).status, 404);
  assert.equal(app.storageBudget.total(), 0);
  assert.deepEqual(app.counts(), { pins: 2, opens: 2, releases: 2 });
  const large = await app.submit('large-log', { params: { fail: true, large_log: true } });
  assert.equal(large.status, 202);
  const largeLog = (await app.waitForStatus(large.json.job, 'failed')).log_tail;
  assert.ok(largeLog.length < 200);
  assert.ok(Buffer.byteLength(largeLog.join('\n')) <= 16 * 1024);
  assert.equal(largeLog.at(-1), 'scene failed ');
  const zip = await app.submit('zip-result', { output_format: 'segments_zip' });
  assert.equal(zip.status, 202);
  const zipJob = await app.waitForStatus(zip.json.job, 'completed');
  const archive = await app.request('GET', zipJob.artifacts[0].url);
  assert.equal(archive.headers['content-type'], 'application/zip');
  assert.equal(archive.headers['content-disposition'], 'attachment; filename="render.zip"');
});

test('GL video expires manifests and shared artifact charges after 24 hours', async t => {
  const app = await setup(t);
  const submitted = await app.submit('expiry');
  assert.equal(submitted.status, 202);
  const retention = 24 * 60 * 60 * 1000;
  assert.equal(submitted.json.retention_ms, retention);
  const job = await app.waitForStatus(submitted.json.job, 'completed');
  const charge = app.storageBudget.total();
  assert.ok(charge > 0);
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + retention + 1000);
  try {
    assert.equal((await app.request('GET', job.status_url)).status, 404);
    assert.equal((await app.request('GET', job.artifacts[0].url)).status, 404);
    const retried = await app.submit('expiry');
    assert.equal(retried.status, 202);
    assert.notEqual(retried.json.job.id, job.id);
    await app.waitForStatus(retried.json.job, 'completed');
    assert.equal(app.storageBudget.total(), charge);
  } finally { t.mock.restoreAll(); }
});

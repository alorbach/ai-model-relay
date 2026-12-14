'use strict';
const assert = require('assert');
const { Readable } = require('stream');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { createBlenderRoutes, blenderConfigFromEnv } = require('../src/render-blender-routes');
const { normalizeBlender, BLENDER_PERFORMANCE_PRESETS } = require('../src/relay-settings');
(async () => {
  let current = normalizeBlender({ profile: 'quiet' });
  assert.strictEqual(blenderConfigFromEnv({}).streamTimeoutMs, undefined);
  assert.strictEqual(blenderConfigFromEnv({ AI_MODEL_RELAY_BLENDER_STREAM_TIMEOUT_MS: '30000' }).streamTimeoutMs, 30000);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'blender-snapshot-'));
  let released = 0;
  const pending = new Map();
  const manager = {
    running: new Map(), queue: [],
    enqueue(metadata, runner) {
      const id = metadata.requestId;
      this.queue.push({ id, status: 'queued' });
      return { id, promise: new Promise(resolve => pending.set(id, resolve)) };
    },
    cancel(id) {
      this.queue = this.queue.filter(job => job.id !== id);
      pending.get(id)?.({ success: false, category: 'cancelled', termination_confirmed: true });
      return true;
    },
  };
  const config = { enabled: true, labTrustedPythonOnly: true, dockerExecutable: process.execPath, imageId: 'sha256:' + 'a'.repeat(64), artifactRoot: path.join(root, 'artifacts'), artifactPrivateRootConfirmed: true, streamTimeoutMs: 30000 };
  const routes = createBlenderRoutes({
    config,
    jobManager: manager, security: {}, requirePairing: () => 'https://paired.example',
    getBlenderSettings: () => current,
    uploads: { pin: async () => ({ sizeBytes: 300 * 1024 ** 2, release: async () => { released++; } }) },
  });
  async function submit(requestId, frames = 1, streamPayload) {
    const data = Buffer.from(JSON.stringify({ request_id: requestId, payload: streamPayload || { script: 'pass', frames } }));
    const req = Readable.from([data]);
    Object.assign(req, { url: '/v1/relay/jobs/render/blender', method: 'POST', headers: { origin: 'https://paired.example', 'x-alorbach-bridge-token': 'token', 'content-type': 'application/json', 'content-length': data.length } });
    const result = {};
    const res = { setHeader() {}, writeHead(status) { result.status = status; }, end(body) { result.body = JSON.parse(body); } };
    await routes.handle(req, res, new URL(req.url, 'http://localhost'));
    return result;
  }
  try {
    const first = await submit('first', 2);
    assert.strictEqual(first.status, 202);
    assert.strictEqual(first.body.job.limits.cpu_limit, 1);
    assert.strictEqual(first.body.job.limits.timeout_ms, 30000);
    assert.strictEqual(routes.availability().streaming.timeout_ms, 30000);
    current = normalizeBlender({ profile: 'balanced', limits: { max_frames: 1 } });
    const replay = await submit('first', 2);
    assert.strictEqual(replay.status, 202, 'new frame cap must not invalidate an admitted idempotent retry');
    assert.deepStrictEqual(replay.body.job.limits, first.body.job.limits);
    assert.strictEqual((await submit('over-new-cap', 2)).status, 400);
    const next = await submit('next');
    assert.strictEqual(next.body.job.limits.cpu_limit, 2);
    assert.strictEqual(next.body.job.limits.max_frames, 1);
    const cancelReq = Readable.from([]);
    Object.assign(cancelReq, { url: first.body.job.cancel_url, method: 'POST', headers: { origin: 'https://paired.example', 'x-alorbach-bridge-token': 'token' } });
    const cancelRes = { setHeader() {}, writeHead() {}, end() {} };
    await routes.handle(cancelReq, cancelRes, new URL(cancelReq.url, 'http://localhost'));
    const stream = { upload_id: '11111111-1111-4111-8111-111111111111', input_type: 'blend', frame_end: 3600 };
    current = normalizeBlender({ profile: 'large' });
    const large = await submit('large', 1, stream);
    assert.strictEqual(large.status, 202, 'extended frames and scene input must be admitted under the large profile');
    assert.strictEqual(large.body.job.limits.timeout_ms, 30000);
    current = normalizeBlender({ profile: 'custom', limits: { ...current.limits, ...BLENDER_PERFORMANCE_PRESETS.fast.limits } }, current);
    const faster = await submit('large-fast', 1, stream);
    assert.strictEqual(faster.status, 202);
    assert.strictEqual(faster.body.job.limits.cpu_threads, 4);
    assert.strictEqual(faster.body.job.limits.cpu_limit, 4);
    assert.strictEqual(faster.body.job.limits.gpu_frame_pause_ms, 0);
    assert.strictEqual(faster.body.job.limits.max_input_bytes, 8 * 1024 ** 3);
    assert.strictEqual(faster.body.job.limits.cpu_shares, large.body.job.limits.cpu_shares);
    assert.strictEqual(faster.body.job.limits.nice, large.body.job.limits.nice);
    const originalReplay = await submit('large', 1, stream);
    assert.deepStrictEqual(originalReplay.body.job.limits, large.body.job.limits, 'queued job retains its original snapshot');
    const uncapped = createBlenderRoutes({ config: { ...config, streamTimeoutMs: undefined }, jobManager: manager,
      security: {}, requirePairing: () => 'https://paired.example', getBlenderSettings: () => current });
    assert.strictEqual(uncapped.availability().streaming.timeout_ms, 86400000, 'unset operator ceiling must allow the 24-hour profile');
    await uncapped.close();
    current = normalizeBlender({ profile: 'balanced' });
    const largeReplay = await submit('large', 1, stream);
    assert.strictEqual(largeReplay.status, 202);
    assert.deepStrictEqual(largeReplay.body.job.limits, large.body.job.limits);
    assert.strictEqual((await submit('too-many', 1, stream)).status, 400);
    assert.strictEqual((await submit('too-big', 1, { ...stream, frame_end: 1 })).status, 413);
  } finally { await routes.close(); await fs.rm(root, { recursive: true, force: true }); }
  assert.strictEqual(released, 3, 'admitted and rejected upload leases must both be released');
  console.log('Blender settings snapshot tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });

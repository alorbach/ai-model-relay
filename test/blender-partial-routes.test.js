'use strict';
const assert = require('assert');
const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough, Readable } = require('stream');
const { createBlenderRoutes } = require('../src/render-blender-routes');
const { JobManager } = require('../src/job-manager');
const { validateArtifact } = require('../src/render-blender-integrity');
const { png, zip } = require('./blender-stream-fixture');
const origin = 'http://127.0.0.1:8787', prefix = '/v1/relay/jobs/render/blender';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const image = png(64, 64), name = n => `frame-${String(n).padStart(6, '0')}.png`;
const archive = zip([1, 2].map(n => ({ name: name(n), bytes: image })));
const entrySize = 30 + name(1).length + 20 + image.length + 24;
async function scenario(mode, format = 'png_zip') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'blender-partial-route-'));
  const manager = new JobManager();
  let removalWaiting, releaseRemoval, started = false, killed = false;
  const removing = new Promise(resolve => { removalWaiting = resolve; });
  const removalGate = new Promise(resolve => { releaseRemoval = resolve; });
  const spawn = (executable, rawArgs) => {
    const args = rawArgs.slice(2), child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const inputEnded = new Promise(resolve => child.stdin.once('end', resolve));
    child.stdin.resume();
    child.kill = () => { killed = true; child.stdout.destroy(); child.stdin.destroy(); setImmediate(() => child.emit('close', -1)); };
    setImmediate(async () => {
      const end = bytes => { child.stdout.end(bytes); child.emit('close', 0); };
      if (args[1] === 'create') end('a'.repeat(64));
      else if (args[1] === 'start') {
        await inputEnded;
        started = true;
        let bytes = mode === 'zero' ? archive.subarray(0, entrySize - 1) : archive.subarray(0, entrySize + 85);
        if (mode === 'badpng') { bytes = Buffer.from(bytes); bytes[30 + name(1).length + 20 + 29] ^= 1; }
        if (mode === 'quota') bytes = Buffer.alloc(1024 * 1024 + 1);
        child.stdout.write(bytes);
        if (mode === 'exit') { child.stdout.end(); child.emit('close', 1); }
      } else if (args[1] === 'rm') {
        removalWaiting(); await removalGate;
        if (mode === 'unconfirmed') { child.stdout.end(); child.emit('close', 1); } else end(args.at(-1));
      } else if (args[1] === 'ls') { child.stdout.end(); child.emit('close', 1); }
      else throw new Error(`Unexpected Docker call ${args}`);
    });
    return child;
  };
  const routes = createBlenderRoutes({ config: { enabled: true, labTrustedPythonOnly: true, dockerExecutable: process.execPath,
    imageId: 'sha256:' + 'a'.repeat(64), streamTimeoutMs: 80, artifactRoot: root, artifactPrivateRootConfirmed: true, spawn },
    jobManager: manager, security: {}, requirePairing: () => origin,
    getBlenderSettings: () => ({ profile: 'custom', limits: { max_output_bytes: 1024 * 1024, max_frames: 3600 } }),
    uploads: { pin: async () => ({ sizeBytes: 1, open: async () => Readable.from([Buffer.from('x')]), release: async () => {} }) } });
  async function call(url, method = 'GET', body, token = 'owner') {
    const bytes = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0);
    const request = Readable.from(bytes.length ? [bytes] : []);
    Object.assign(request, { url, method, headers: { origin, 'x-alorbach-bridge-token': token, 'content-type': 'application/json', 'content-length': String(bytes.length) } });
    let status, data;
    const response = { setHeader() {}, writeHead(code) { status = code; }, end(value) { data = value; } };
    await routes.handle(request, response, new URL(url, origin));
    return { status, body: data ? JSON.parse(data) : null };
  }
  try {
    const payload = { upload_id: crypto.randomUUID(), input_type: 'python', width: 64, height: 64, frame_end: 2, output_format: format };
    const admitted = await call(prefix, 'POST', { request_id: mode, payload });
    assert.strictEqual(admitted.status, 202);
    const statusUrl = admitted.body.job.status_url;
    if (mode === 'cancel') {
      while (!started) await wait(1);
      await call(admitted.body.job.cancel_url, 'POST');
    }
    await Promise.race([removing, wait(2000).then(() => { throw new Error('removal not reached'); })]);
    const waiting = (await call(statusUrl)).body.job;
    assert.deepStrictEqual(waiting.artifacts, [], 'Nothing visible before confirmed daemon removal');
    assert(manager.running.size > 0, 'GPU lane remains occupied until daemon removal');
    const filesBefore = await fs.readdir(root, { recursive: true });
    assert(!filesBefore.some(file => path.basename(file) === 'published.json'), 'No publication before termination confirmation');
    releaseRemoval();
    let job;
    for (let n = 0; n < 2000; n++) {
      job = (await call(statusUrl)).body.job;
      if (['failed', 'cancelled', 'quarantined'].includes(job.status)) break;
      await wait(2);
    }
    if (mode === 'timeout' && format === 'png_zip') {
      assert.strictEqual(job.status, 'failed'); assert.strictEqual(job.code, 'blender_timeout');
      assert.strictEqual(job.partial, true); assert.strictEqual(job.frame_count, 1); assert.strictEqual(job.expected_frame_count, 2);
      assert.strictEqual(job.termination_confirmed, true); assert.strictEqual(job.artifacts.length, 1);
      const replay = await call(prefix, 'POST', { request_id: mode, payload });
      assert.strictEqual(replay.body.job.id, job.id); assert.strictEqual(replay.body.job.partial, true);
      assert.strictEqual((await call(job.artifacts[0].url, 'GET', undefined, 'other')).status, 404);
      const workspace = (await fs.readdir(root)).find(file => !file.startsWith('.'));
      const bytes = await fs.readFile(path.join(root, workspace, 'output.bin'));
      // Artifact-store wrapper is 80 bytes, never part of the HTTP ZIP payload.
      const payloadBytes = bytes.subarray(80);
      await validateArtifact(Readable.from([payloadBytes]), { ...payload, frame_start: 1, frame_end: 1, frame_step: 1 });
      assert.strictEqual(payloadBytes.length, job.artifacts[0].size_bytes);
      assert.deepStrictEqual(payloadBytes.subarray(30 + name(1).length + 20, 30 + name(1).length + 20 + image.length), image);
      assert.strictEqual(killed, true);
    } else {
      assert.notStrictEqual(job.partial, true, `${mode}/${format}`); assert.deepStrictEqual(job.artifacts, []);
      if (mode === 'unconfirmed') { assert.strictEqual(job.status, 'quarantined'); assert.strictEqual(job.termination_confirmed, false); }
      else assert(['failed', 'cancelled'].includes(job.status), JSON.stringify(job));
      if (mode === 'quota') assert.strictEqual(job.code, 'blender_output_limit');
    }
    if (mode !== 'unconfirmed') await routes.close();
    // Quarantine intentionally retains the strict GPU reservation and rejects
    // shutdown readiness; release only in this test after independently knowing
    // that no real process exists (all child processes above are mocks).
    else await assert.rejects(routes.close(), /termination is unconfirmed/);
  } finally {
    releaseRemoval();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
}
(async () => {
  for (const mode of ['timeout', 'zero', 'badpng', 'cancel', 'exit', 'unconfirmed', 'quota']) await scenario(mode);
  await scenario('timeout', 'mp4'); await scenario('timeout', 'both');
  console.log('Partial HTTP gate: confirmed timeout only, private staging, strict final ZIP, count/status/idempotency/owner checks and cancel/quota/parser/exit/quarantine/video rejection passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

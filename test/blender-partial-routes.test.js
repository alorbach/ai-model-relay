'use strict';
const assert = require('assert');
const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough, Readable } = require('stream');
const { createBlenderRoutes } = require('../src/render-blender-routes');
const { RenderArtifactStore } = require('../src/render-artifact-store');
const http = require('http');
const { once } = require('events');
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
  const faultUploadId = crypto.randomUUID();
  let faultReleaseEntered, rejectFaultRelease;
  const faultEntered = new Promise(resolve => { faultReleaseEntered = resolve; });
  const faultRelease = new Promise((resolve, reject) => { rejectFaultRelease = reject; });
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
        if (format !== 'png_zip') {
          child.stderr.write('relay-blender-render-v1 start\nrelay-blender-render-v1 frame 1 30 25\n');
          return;
        }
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
    imageId: 'sha256:' + 'a'.repeat(64), streamTimeoutMs: 80, downloadIdleTimeoutMs: 40, artifactRoot: root, artifactPrivateRootConfirmed: true, spawn },
    jobManager: manager, security: {}, requirePairing: () => origin,
    getBlenderSettings: () => ({ profile: 'custom', limits: { max_output_bytes: 1024 * 1024, max_frames: 3600 } }),
    uploads: { pin: async ({ id }) => id === faultUploadId
      ? { sizeBytes: 256 * 1024 ** 2 + 1, release: () => { faultReleaseEntered(); return faultRelease; } }
      : { sizeBytes: 1, open: async () => Readable.from([Buffer.from('x')]), release: async () => {} } } });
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
    if (format !== 'png_zip') {
      assert.strictEqual(waiting.status, 'running');
      assert.deepStrictEqual(waiting.progress, { frames_rendered: 1, total_frames: 2, percent: 50 });
      assert.strictEqual(waiting.render_stats.seconds_per_frame, 0.025);
      assert.strictEqual(waiting.render_stats.ended_at, null);
      assert.strictEqual([...manager.running.values()][0].progress, 50);
    }
    const filesBefore = await fs.readdir(root, { recursive: true });
    assert(!filesBefore.some(file => path.basename(file) === 'published.json'), 'No publication before termination confirmation');
    releaseRemoval();
    let job;
    for (let n = 0; n < 2000; n++) {
      job = (await call(statusUrl)).body.job;
      if (['failed', 'cancelled', 'quarantined'].includes(job.status)) break;
      await wait(2);
    }
    if (['timeout', 'download-fault'].includes(mode) && format === 'png_zip') {
      assert.strictEqual(job.status, 'failed'); assert.strictEqual(job.code, 'blender_timeout');
      assert.strictEqual(job.partial, true); assert.strictEqual(job.frame_count, 1); assert.strictEqual(job.expected_frame_count, 2);
      assert.strictEqual(job.worker_backend, 'cuda');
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

      if (mode === 'download-fault') {
        const originalOpen = RenderArtifactStore.prototype.openArtifactStream;
        let reader, destroyedChecks = 0;
        const statuses = [];
        const faulting = call(prefix, 'POST', { request_id: 'fault-at-download-boundary', payload: { upload_id: faultUploadId, input_type: 'python' } });
        await faultEntered;
        RenderArtifactStore.prototype.openArtifactStream = async function(request) {
          reader = await originalOpen.call(this, request);
          return reader;
        };
        const request = Readable.from([]);
        Object.assign(request, { url: job.artifacts[0].url, method: 'GET', headers: { origin, 'x-alorbach-bridge-token': 'owner', 'content-length': '0' } });
        const response = { setHeader() {}, setTimeout() {}, writeHead(status) { statuses.push(status); }, end() {},
          get destroyed() {
            // The second check is the final check inside openDownload(). Reject
            // another request's pending cleanup now: its continuation sets the
            // fault before the caller resumes from await openDownload().
            if (++destroyedChecks === 2) rejectFaultRelease(new Error('late lease cleanup fault'));
            return false;
          } };
        try {
          await routes.handle(request, response, new URL(request.url, origin));
          assert.deepStrictEqual(statuses, [503], 'late storage fault must prevent any 200 headers');
          assert.equal(reader.closed, true, 'late fault must close the acquired artifact reader');
          assert.equal((await faulting).status, 413);
        } finally { RenderArtifactStore.prototype.openArtifactStream = originalOpen; }
        const store = await routes.initializeStorage();
        await assert.rejects(routes.close(), /storage lease cleanup is unconfirmed/);
        // No worker remains in this mock; explicitly reconcile its retained root.
        await store.close();
      } else {

      // Real HTTP idle timeout releases a reader even when the source stalls.
      // Then delay a real filesystem reader's open result across shutdown and
      // verify the root remains owned until that late reader closes.
      const downloadServer = http.createServer((req, res) => {
        routes.handle(req, res, new URL(req.url, origin)).catch(error => res.destroy(error));
      });
      await new Promise(resolve => downloadServer.listen(0, '127.0.0.1', resolve));
      const originalOpen = RenderArtifactStore.prototype.openArtifactStream;
      function download() {
        return new Promise((resolve, reject) => {
          const req = http.get({ hostname: '127.0.0.1', port: downloadServer.address().port, path: job.artifacts[0].url,
            headers: { Origin: origin, 'X-Alorbach-Bridge-Token': 'owner' } }, response => {
            response.resume(); response.on('error', reject); response.on('end', () => resolve(response.statusCode));
          });
          req.on('error', reject);
        });
      }
      try {
        const stalled = new PassThrough();
        const stalledClosed = once(stalled, 'close');
        RenderArtifactStore.prototype.openArtifactStream = async () => stalled;
        await assert.rejects(download(), /socket hang up|aborted|reset/i);
        await stalledClosed;
        assert.equal(stalled.closed, true, 'idle download source must close');

        let openEntered, releaseOpen, lateStream;
        const entered = new Promise(resolve => { openEntered = resolve; });
        const openGate = new Promise(resolve => { releaseOpen = resolve; });
        RenderArtifactStore.prototype.openArtifactStream = async function(request) {
          lateStream = await originalOpen.call(this, request);
          openEntered(); await openGate;
          return lateStream;
        };
        const downloading = download();
        await entered;
        let shutdownComplete = false;
        const shuttingDown = routes.close().then(() => { shutdownComplete = true; });
        await wait(5);
        assert.equal(shutdownComplete, false, 'shutdown waits for pending download opens');
        assert((await fs.readdir(root)).includes('.owner-lock'));
        releaseOpen();
        assert.equal(await downloading, 503);
        await shuttingDown;
        assert.equal(lateStream.closed, true, 'late reader must close before root release');
        assert(!(await fs.readdir(root)).includes('.owner-lock'));
      } finally {
        RenderArtifactStore.prototype.openArtifactStream = originalOpen;
        downloadServer.closeAllConnections();
        await new Promise(resolve => downloadServer.close(resolve));
      }
      }
    } else {
      assert.notStrictEqual(job.partial, true, `${mode}/${format}`); assert.deepStrictEqual(job.artifacts, []);
      assert.strictEqual(job.worker_backend, undefined, `${mode}/${format}`);
      if (mode === 'unconfirmed') { assert.strictEqual(job.status, 'quarantined'); assert.strictEqual(job.termination_confirmed, false); }
      else assert(['failed', 'cancelled'].includes(job.status), JSON.stringify(job));
      if (mode === 'quota') assert.strictEqual(job.code, 'blender_output_limit');
    }
    if (mode === 'download-fault') await assert.rejects(routes.close(), /storage lease cleanup is unconfirmed/);
    else if (mode !== 'unconfirmed') await routes.close();
    // Quarantine intentionally retains the strict GPU reservation and rejects
    // shutdown readiness; release only in this test after independently knowing
    // that no real process exists (all child processes above are mocks).
    else {
      const store = await routes.initializeStorage();
      await assert.rejects(routes.close(), /termination is unconfirmed/);
      // Only mocked children ran; retain the quarantine markers while releasing
      // the fixture's open Windows handle before removing its temporary root.
      await store.lock.close();
    }
  } finally {
    releaseRemoval();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
}
(async () => {
  for (const mode of ['timeout', 'zero', 'badpng', 'cancel', 'exit', 'unconfirmed', 'quota']) await scenario(mode);
  await scenario('download-fault');
  await scenario('timeout', 'mp4'); await scenario('timeout', 'both');
  console.log('Partial HTTP gate: confirmed timeout only, private staging, strict final ZIP, count/status/idempotency/owner checks and cancel/quota/parser/exit/quarantine/video rejection passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

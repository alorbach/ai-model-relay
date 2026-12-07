'use strict';
const assert = require('assert');
const http = require('http');
const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Readable, PassThrough } = require('stream');
const { createUpscaleRoutes, UPSCALE_PREFIX: prefix } = require('../src/upscale-coordinator-routes');
const { RenderArtifactStore } = require('../src/render-artifact-store');
const { RenderStorageBudget } = require('../src/render-storage-budget');
const { JobManager } = require('../src/job-manager');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const origin = 'https://upscale.example';
async function fixture(downloadIdleTimeoutMs = 30000, producerReadDelayMs = 0) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'encode-lifecycle-'));
  const imageId = require('../src/upscale-video-sandbox').EXPERIMENT_IMAGE, uploadId = crypto.randomUUID();
  const jobManager = new JobManager(), storageBudget = new RenderStorageBudget();
  const security = { normalizeOrigin: value => value, getPairing: () => true };
  const requirePairing = (req, res) => { if (req.headers.origin === origin && req.headers['x-alorbach-bridge-token'] === 'owner') return origin; res.writeHead(403); res.end('{}'); return null; };
  let blockSecond = false, secondEntered = false, nextPinGate, releasedPins = 0, startedWorkers = 0;
  const routes = createUpscaleRoutes({ config: { enabled: true, imageId, artifactRoot: root, artifactPrivateRootConfirmed: true, downloadIdleTimeoutMs,
    validationEvidence: { image_id: imageId, cuda_upscale_verified: true, independent_video_verifier_verified: true, cancellation_removal_verified: true, hostile_input_limits_verified: true } },
    jobManager, security, requirePairing, storageBudget,
    uploads: { async pin() {
      const gate = nextPinGate; nextPinGate = null; if (gate) { gate.entered(); await gate.wait; }
      return { sizeBytes: 1, async open() { return Readable.from([Buffer.from('x')]); }, async release() { releasedPins++; } };
    } },
    sandbox: { availability: () => ({ execution_configured: true }), async runStream(settings, session, input, output) {
      startedWorkers++;
      if (producerReadDelayMs) await delay(producerReadDelayMs);
      for await (const chunk of input) {} output.write(Buffer.from('verified-output'));
      return { success: true, size_bytes: 15, termination_confirmed: true };
    } },
    verifier: { availability: () => ({ content_verification_available: true }), async verifyVideo(settings, source, input, signal, sourceBytes) {
      let originalBytes = 0; for await (const chunk of source) originalBytes += chunk.length; assert.equal(originalBytes, sourceBytes);
      for await (const chunk of input) {}
      if (blockSecond && settings.scale === 4) {
        secondEntered = true;
        await new Promise(resolve => { signal.addEventListener('abort', resolve, { once: true }); if (signal.aborted) resolve(); });
        return { success: false, termination_confirmed: true };
      }
      return { success: true, content_verified: true, termination_confirmed: true };
    } } });
  storageBudget.initializeWith(() => routes.initializeStorage());
  const store = await routes.initializeStorage();
  const server = http.createServer((req, res) => routes.handle(req, res, new URL(req.url, 'http://localhost')).catch(error => res.destroy(error)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  function call(target, body, method = 'POST', token = 'owner') {
    const bytes = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: target, method,
        headers: { Origin: origin, 'X-Alorbach-Bridge-Token': token, 'Content-Type': 'application/json', 'Content-Length': bytes.length } }, res => {
        const parts = []; res.on('data', chunk => parts.push(chunk)); res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, body: res.headers['content-type'] === 'video/x-matroska' ? Buffer.concat(parts) : JSON.parse(Buffer.concat(parts).toString() || '{}') }));
      }); req.on('error', reject); req.end(bytes);
    });
  }
  const post = (request_id, scale = 2) => call(prefix, { request_id, payload: { upload_id: uploadId, source_mime_type: 'video/x-matroska', scale } });
  async function terminal(url) {
    for (let n = 0; n < 300; n++) { const result = await call(url, undefined, 'GET'); if (['completed', 'failed', 'cancelled', 'quarantined'].includes(result.body.job?.status)) return result.body.job; await delay(5); }
    throw new Error('Job did not terminate');
  }
  return { root, routes, jobManager, call, post, terminal, block() { blockSecond = true; }, entered: () => secondEntered,
    releasedPins: () => releasedPins, startedWorkers: () => startedWorkers,
    holdNextPin() {
      let release, entered;
      const wait = new Promise(resolve => { release = resolve; }), entry = new Promise(resolve => { entered = resolve; });
      nextPinGate = { wait, entered }; return { entered: entry, release };
    },
    async cleanup(expectFault = false) {
      server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
      if (expectFault) await assert.rejects(routes.close(), /unconfirmed/); else await routes.close();
      // Fault fixtures retain the quarantine marker but own this mock lock.
      await store.lock.close();
      await fs.rm(root, { recursive: true, force: true });
    } };
}
(async () => {
  // A tiny upload can close its source while its entire contents remain in the
  // Transform buffer, before a real Docker start has consumed stdin. Source
  // close alone must not reject a valid job or open a second lease reader early.
  {
    const f = await fixture(30000, 30);
    try {
      const accepted = await f.post('delayed-tiny-source-consumer');
      assert.equal((await f.terminal(accepted.body.job.status_url)).status, 'completed');
      assert.equal(f.startedWorkers(), 1);
    } finally { await f.cleanup(); }
  }
  // Shutdown must see an artifact reader acquired by an asynchronous open that
  // has not yet returned to the route. It must wait for then destroy that lease.
  {
    const f = await fixture(); const original = RenderArtifactStore.prototype.openArtifactStream;
    let releaseOpen, openEntered;
    const entered = new Promise(resolve => { openEntered = resolve; });
    const gate = new Promise(resolve => { releaseOpen = resolve; });
    try {
      const accepted = await f.post('pending-open'); const completed = await f.terminal(accepted.body.job.status_url);
      RenderArtifactStore.prototype.openArtifactStream = async function (...args) {
        const reader = await original.apply(this, args); if (this.root === f.root) { openEntered(); await gate; } return reader;
      };
      const download = f.call(completed.artifacts[0].url, undefined, 'GET').catch(() => null);
      await entered;
      let closed = false; const shutdown = f.routes.close().then(() => { closed = true; });
      await delay(25); assert.equal(closed, false, 'Shutdown waits for pending artifact acquisition');
      releaseOpen(); await shutdown; await download;
      assert.equal(closed, true, 'Shutdown closes late-opened artifact reader');
    } finally { releaseOpen(); RenderArtifactStore.prototype.openArtifactStream = original; await f.cleanup(); }
  }
  // A reader with no response progress is bounded by the response idle timeout,
  // and destruction must release the underlying real artifact-store lease.
  {
    const f = await fixture(30); const original = RenderArtifactStore.prototype.openArtifactStream;
    let source;
    try {
      const accepted = await f.post('idle-download'); const completed = await f.terminal(accepted.body.job.status_url);
      RenderArtifactStore.prototype.openArtifactStream = async function (...args) {
        const reader = await original.apply(this, args); if (this.root !== f.root) return reader;
        source = reader; const stalled = new PassThrough(); stalled.once('close', () => reader.destroy()); return stalled;
      };
      const started = Date.now();
      await Promise.race([f.call(completed.artifacts[0].url, undefined, 'GET').catch(() => null), delay(2000).then(() => { throw new Error('Download idle timeout did not fire'); })]);
      assert.ok(Date.now() - started < 1500); assert.ok(source?.destroyed, 'Idle timeout destroys the underlying storage reader');
    } finally { RenderArtifactStore.prototype.openArtifactStream = original; await f.cleanup(); }
  }
  // A cleanup fault gates new work/downloads but preserves authenticated status
  // and cancellation access for both queued and already running jobs.
  {
    const f = await fixture(); const original = RenderArtifactStore.prototype.releaseWorker;
    let releaseBlocker;
    try {
      f.block();
      const blocker = f.jobManager.run({ provider: 'local-image' }, () => new Promise(resolve => { releaseBlocker = resolve; }));
      await delay(5);
      const fault = await f.post('fault', 2), running = await f.post('running', 4), queued = await f.post('queued', 2), legacy = await f.post('legacy', 2);
      let failOnce = true;
      RenderArtifactStore.prototype.releaseWorker = function (...args) {
        if (this.root === f.root && failOnce) { failOnce = false; return Promise.reject(new Error('Injected marker I/O failure')); }
        return original.apply(this, args);
      };
      releaseBlocker({ success: true }); await blocker;
      assert.equal((await f.terminal(fault.body.job.status_url)).status, 'quarantined');
      assert.equal(f.startedWorkers(), 1, 'Uncertain marker cleanup retains the GPU lane');
      assert.equal(f.releasedPins(), 0, 'Quarantine retains the source lease');
      const replay = await f.post('fault', 2);
      assert.equal(replay.status, 202, 'A lost 202 can be recovered while storage is faulted');
      assert.equal(replay.body.replayed, true); assert.equal(replay.body.job.id, fault.body.job.id);
      assert.equal(replay.body.job.status, 'quarantined');
      assert.equal((await f.post('fault', 4)).status, 409, 'Faulted replay still checks the normalized payload');
      assert.equal(f.startedWorkers(), 1, 'Faulted replay does not enqueue or execute new work');
      assert.equal((await f.call(running.body.job.status_url, undefined, 'GET')).status, 200);
      assert.equal((await f.post('new-work')).status, 503);
      assert.equal((await f.call(queued.body.job.status_url, undefined, 'GET', 'wrong')).status, 403);
      assert.equal((await f.call(queued.body.job.status_url, undefined, 'DELETE')).body.job.status, 'cancelled');
      assert.equal((await f.call(prefix + '/cancel', { request_id: 'legacy' })).body.job.status, 'cancelled');
      assert.equal((await f.call(running.body.job.cancel_url)).body.cancel_requested, true);
      assert.equal((await f.terminal(running.body.job.status_url)).status, 'cancelled');
    } finally { RenderArtifactStore.prototype.releaseWorker = original; await f.cleanup(true); }
  }
  // Admission and download may pass their initial healthy check, then await a
  // capability while another worker reports a storage fault. Recheck health at
  // the actual enqueue/send boundary, releasing the late pin/reader instead.
  {
    const f = await fixture(), originalOpen = RenderArtifactStore.prototype.openArtifactStream, originalRelease = RenderArtifactStore.prototype.releaseWorker;
    let releaseOpen, openEntered, releaseBlocker, heldPin;
    const entered = new Promise(resolve => { openEntered = resolve; }), gate = new Promise(resolve => { releaseOpen = resolve; });
    try {
      const initial = await f.post('existing-artifact'); const completed = await f.terminal(initial.body.job.status_url);
      const blocker = f.jobManager.run({ provider: 'local-image' }, () => new Promise(resolve => { releaseBlocker = resolve; }));
      await delay(5); const fault = await f.post('fault-during-await');
      heldPin = f.holdNextPin();
      const pendingAdmission = f.post('late-pin'); await heldPin.entered;
      let lateReader;
      RenderArtifactStore.prototype.openArtifactStream = async function (...args) {
        const reader = await originalOpen.apply(this, args); if (this.root === f.root) { lateReader = reader; openEntered(); await gate; } return reader;
      };
      const pendingDownload = f.call(completed.artifacts[0].url, undefined, 'GET'); await entered;
      let failOnce = true;
      RenderArtifactStore.prototype.releaseWorker = function (...args) {
        if (this.root === f.root && failOnce) { failOnce = false; return Promise.reject(new Error('Injected concurrent storage fault')); }
        return originalRelease.apply(this, args);
      };
      releaseBlocker({ success: true }); await blocker; await f.terminal(fault.body.job.status_url);
      const pinsBefore = f.releasedPins(); heldPin.release(); releaseOpen();
      const [admission, download] = await Promise.all([pendingAdmission, pendingDownload]);
      assert.equal(admission.status, 503, 'Fault during pin acquisition prevents enqueue');
      assert.equal(download.status, 503, 'Fault during reader acquisition prevents media response');
      await delay(5);
      assert.equal(f.releasedPins(), pinsBefore + 1, 'Rejected admission releases its late-acquired pin');
      assert.equal(f.startedWorkers(), 2, 'The pending admission never starts a worker');
      assert.equal(f.jobManager.queue.length, 0); assert.equal(f.jobManager.running.size, 1);
      assert.equal(lateReader.closed, true, 'Rejected download closes its late-acquired storage reader');
    } finally { heldPin?.release(); releaseOpen(); RenderArtifactStore.prototype.openArtifactStream = originalOpen; RenderArtifactStore.prototype.releaseWorker = originalRelease; await f.cleanup(true); }
  }
  console.log('upscale coordinator storage-fault cancellation and download lifecycle tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });

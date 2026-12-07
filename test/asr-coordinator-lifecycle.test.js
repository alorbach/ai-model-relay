'use strict';
const assert = require('assert');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const http = require('http');
const { Readable, PassThrough } = require('stream');
const { createAsrRoutes, ASR_PREFIX } = require('../src/asr-coordinator-routes');
const { RenderStorageBudget } = require('../src/render-storage-budget');
const { JobManager } = require('../src/job-manager');
const origin = 'https://asr.example', imageId = 'sha256:' + 'a'.repeat(64);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function harness() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'asr-lifecycle-'));
  let gate, runs = 0, shortIdle = false;
  const config = { enabled: true, imageId, artifactRoot: root, artifactPrivateRootConfirmed: true,
    validationEvidence: { image_id: imageId, cuda_asr_verified: true, word_timestamps_verified: true, cancellation_removal_verified: true } };
  const security = { normalizeOrigin: value => value, getPairing: () => true };
  const requirePairing = (req, res) => {
    if (req.headers.origin === origin && ['owner', 'other'].includes(req.headers['x-alorbach-bridge-token'])) return origin;
    res.writeHead(403); res.end('{}'); return null;
  };
  const uploads = { async pin() { return { sizeBytes: 1, open: async () => Readable.from([Buffer.from('a')]), release: async () => {} }; } };
  const sandbox = { availability: () => ({ configured: true }), async run(settings, session, input) {
    for await (const _ of input) {}
    runs++;
    if (gate) await gate.promise;
    return { success: true, termination_confirmed: true, text: 'word', language: 'en', duration: 1,
      words: [{ word: 'word', start: 0, end: 1 }], segments: [{ text: 'word', start: 0, end: 1 }] };
  } };
  const storageBudget = new RenderStorageBudget();
  const jobManager = new JobManager();
  const routes = createAsrRoutes({ config, uploads, security, requirePairing, sandbox, storageBudget, jobManager });
  storageBudget.initializeWith(() => routes.initializeStorage());
  const store = await routes.initializeStorage();
  const server = http.createServer(async (req, res) => {
    // Shorten only the intentional idle-abort case. Barrier-based shutdown and
    // fault cases must retain their full timeout while other work settles.
    const setTimeout = res.setTimeout.bind(res);
    res.setTimeout = (ms, cb) => { if (ms) assert.equal(ms, 30000); return setTimeout(ms && shortIdle ? 30 : ms, cb); };
    try { if (!await routes.handle(req, res, new URL(req.url, 'http://localhost'))) { res.writeHead(404); res.end('{}'); } }
    catch (error) { res.destroy(error); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  function call(url, method = 'GET', body, token = 'owner') {
    const bytes = Buffer.isBuffer(body) ? body : body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0);
    const result = new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: url, method,
        headers: { Origin: origin, 'X-Alorbach-Bridge-Token': token, 'Content-Type': 'application/json', 'Content-Length': bytes.length } }, res => {
        const parts = []; res.on('data', chunk => parts.push(chunk)); res.on('error', reject);
        res.on('end', () => { const data = Buffer.concat(parts).toString(); resolve({ status: res.statusCode, body: res.headers['content-type']?.startsWith('application/json') ? JSON.parse(data || '{}') : data }); });
      }); req.on('error', reject); req.end(bytes);
    });
    // Some calls intentionally stay pending across a test barrier. Observe
    // transport rejection immediately so an ECONNRESET cannot become an
    // unhandled rejection before its later assertion awaits this same promise.
    // Returning the original promise preserves every expected-status assertion.
    result.catch(() => {});
    return result;
  }
  const submit = request_id => call(ASR_PREFIX, 'POST', { request_id, payload: { upload_id: '11111111-1111-4111-8111-111111111111', source_mime_type: 'audio/wav' } });
  async function terminal(url) {
    for (let n = 0; n < 300; n++) { const response = await call(url); assert.equal(response.status, 200); if (['completed', 'failed', 'quarantined', 'cancelled'].includes(response.body.job.status)) return response.body.job; await delay(5); }
    throw new Error('Job did not finish');
  }
  return { root, routes, store, config, uploads, storageBudget, jobManager, call, submit, terminal, runCount: () => runs,
    setGate(value) { gate = value; }, setShortIdle(value) { shortIdle = value; }, async dispose() {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await routes.close().catch(error => { if (!/unconfirmed/.test(error.message)) throw error; });
    // Only mock workers run here; retain the quarantine marker but release the
    // fixture's OS handle after all coordinator work has settled.
    await store.lock.close();
    await fs.rm(root, { recursive: true, force: true });
  } };
}

(async () => {
  let h = await harness();
  try {
    const admitted = await h.submit('complete');
    const completed = await h.terminal(admitted.body.job.status_url);
    const originalOpen = h.store.openArtifactStream.bind(h.store);
    let stalled;
    h.store.openArtifactStream = async request => {
      const reader = await originalOpen(request);
      stalled = new PassThrough(); stalled.once('close', () => reader.destroy()); return stalled;
    };
    h.setShortIdle(true);
    await assert.rejects(h.call(completed.artifacts[0].url), /socket hang up|aborted|reset/i);
    h.setShortIdle(false);
    assert.equal(stalled.destroyed, true, 'Idle timeout releases stalled artifact readers');
    h.store.openArtifactStream = originalOpen;

    const opening = deferred(), allowOpen = deferred(); let opened;
    h.store.openArtifactStream = async request => {
      opened = await originalOpen(request); opening.resolve(); await allowOpen.promise; return opened;
    };
    const response = h.call(completed.artifacts[0].url);
    await opening.promise;
    let closeFinished = false;
    const close = h.routes.close().then(() => { closeFinished = true; });
    await delay(5); assert.equal(closeFinished, false, 'Shutdown waits for pending artifact openings');
    allowOpen.resolve();
    await close;
    assert.equal(opened.closed, true, 'Shutdown closes a late artifact reader before the store');
    assert.equal((await response).status, 404);
  } finally { await h.dispose(); }

  h = await harness();
  try {
    const completed = await h.terminal((await h.submit('complete')).body.job.status_url);
    const gate = deferred(); h.setGate(gate);
    const fault = await h.submit('fault');
    const queued = await h.submit('queued');
    const legacyQueued = await h.submit('legacy-queued');
    h.store.releaseWorker = async () => { throw new Error('injected marker failure'); };
    gate.resolve();
    const failed = await h.terminal(fault.body.job.status_url);
    assert.equal(failed.status, 'quarantined');
    assert.equal((await h.call(completed.status_url)).status, 200, 'Storage fault preserves authenticated status');
    assert.equal((await h.call(completed.artifacts[0].url)).status, 503, 'Storage fault blocks downloads');
    const beforeReplay = { runs: h.runCount(), queued: h.jobManager.queue.length };
    let additionalPins = 0; const originalPin = h.uploads.pin.bind(h.uploads);
    h.uploads.pin = async request => { additionalPins++; return originalPin(request); };
    for (const [requestId, expectedId] of [['complete', completed.id], ['fault', failed.id]]) {
      const replay = await h.submit(requestId);
      assert.equal(replay.status, 202, 'Lost 202 can be recovered after storage fault');
      assert.equal(replay.body.job.id, expectedId); assert.equal(replay.body.replayed, true);
    }
    const faultBody = { request_id: 'fault', payload: { upload_id: '11111111-1111-4111-8111-111111111111', source_mime_type: 'audio/wav' } };
    const conflict = await h.call(ASR_PREFIX, 'POST', { ...faultBody, payload: { ...faultBody.payload, language: 'de' } });
    assert.equal(conflict.status, 409, 'Payload conflict remains visible after storage fault');
    const foreign = await h.call(ASR_PREFIX, 'POST', faultBody, 'other');
    assert.equal(foreign.status, 503); assert.equal(foreign.body.job, undefined, 'Replay cannot reveal another owner job');
    assert.equal((await h.call(ASR_PREFIX, 'POST', faultBody, 'invalid')).status, 403);
    assert.equal((await h.call(ASR_PREFIX, 'POST', { padding: 'x'.repeat(17000) })).status, 413, 'Fault replay retains body size cap');
    assert.equal((await h.call(ASR_PREFIX, 'POST', Buffer.from('not json'))).status, 400, 'Fault replay still validates JSON');
    assert.equal((await h.submit('new')).status, 503, 'Storage fault blocks admissions');
    assert.equal(additionalPins, 0, 'Replay and rejected admissions acquire no new source leases');
    assert.equal(h.runCount(), beforeReplay.runs); assert.equal(h.jobManager.queue.length, beforeReplay.queued);
    assert.equal((await h.call(queued.body.job.status_url, 'DELETE')).body.job.status, 'cancelled');
    assert.equal((await h.call(ASR_PREFIX + '/cancel', 'POST', { request_id: 'legacy-queued' })).body.job.status, 'cancelled');
    assert.equal((await h.call(legacyQueued.body.job.status_url)).status, 200);
    h.config.enabled = false;
    for (const url of [ASR_PREFIX, ASR_PREFIX + '/cancel']) {
      let bodyRead = false, status;
      const req = { url, method: 'POST', headers: { origin, 'x-alorbach-bridge-token': 'owner', 'content-type': 'application/json', 'content-length': '2' },
        [Symbol.asyncIterator]() { bodyRead = true; throw new Error('Disabled route must not read body'); } };
      const res = { setHeader() {}, writeHead(value) { status = value; }, end() {} };
      assert.equal(await h.routes.handle(req, res, new URL(url, 'http://localhost')), true);
      assert.equal(status, 503); assert.equal(bodyRead, false, 'Fully disabled route rejects before body read, including legacy cancel');
    }
    await assert.rejects(h.routes.close(), /unconfirmed/);
  } finally { await h.dispose(); }

  for (const waitAt of ['recovery', 'pin']) {
    h = await harness();
    try {
      const gate = deferred(); h.setGate(gate);
      const fault = await h.submit('fault');
      for (let n = 0; !h.runCount() && n < 100; n++) await delay(5);
      assert.equal(h.runCount(), 1, 'Fault worker has passed storage reservation before admission barrier');
      const waiting = deferred(), resume = deferred(); let pins = 0, releases = 0;
      const originalPin = h.uploads.pin.bind(h.uploads);
      h.uploads.pin = async request => {
        pins++;
        const lease = await originalPin(request);
        if (waitAt === 'pin') { waiting.resolve(); await resume.promise; }
        return { ...lease, release: async () => { releases++; await lease.release(); } };
      };
      if (waitAt === 'recovery') {
        const originalReady = h.storageBudget.ready.bind(h.storageBudget);
        h.storageBudget.ready = async () => { await originalReady(); waiting.resolve(); await resume.promise; };
      }
      const pending = h.submit('racing');
      await waiting.promise;
      h.store.releaseWorker = async () => { throw new Error('injected marker failure'); };
      gate.resolve();
      assert.equal((await h.terminal(fault.body.job.status_url)).status, 'quarantined');
      resume.resolve();
      assert.equal((await pending).status, 503, `Fault during ${waitAt} prevents admission`);
      assert.equal(h.jobManager.queue.length, 0, 'Racing job never reaches enqueue');
      assert.equal(pins, waitAt === 'pin' ? 1 : 0);
      assert.equal(releases, waitAt === 'pin' ? 1 : 0, 'An acquired racing source pin is released');
      await assert.rejects(h.routes.close(), /unconfirmed/);
    } finally { await h.dispose(); }
  }

  h = await harness();
  try {
    const completed = await h.terminal((await h.submit('complete')).body.job.status_url);
    const gate = deferred(); h.setGate(gate);
    const fault = await h.submit('fault');
    const opening = deferred(), resume = deferred(); let reader;
    const originalOpen = h.store.openArtifactStream.bind(h.store);
    h.store.openArtifactStream = async request => {
      reader = await originalOpen(request); opening.resolve(); await resume.promise; return reader;
    };
    const pending = h.call(completed.artifacts[0].url);
    await opening.promise;
    h.store.releaseWorker = async () => { throw new Error('injected marker failure'); };
    gate.resolve();
    assert.equal((await h.terminal(fault.body.job.status_url)).status, 'quarantined');
    resume.resolve();
    assert.equal((await pending).status, 404, 'Fault during opening prevents download success headers');
    await delay(5); assert.equal(reader.closed, true, 'Faulted late reader is released');
    await assert.rejects(h.routes.close(), /unconfirmed/);
  } finally { await h.dispose(); }
  console.log('ASR coordinator lifecycle tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });

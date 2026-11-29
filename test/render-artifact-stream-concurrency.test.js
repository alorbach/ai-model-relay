'use strict';

const assert = require('assert');
const fs = require('fs').promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Readable } = require('stream');
const { once } = require('events');
const { RenderArtifactStore } = require('../src/render-artifact-store');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function gated(bytes) {
  const started = deferred(), finish = deferred();
  const stream = (async function* () { started.resolve(); await finish.promise; yield bytes; })();
  return { started: started.promise, finish: finish.resolve, stream };
}
async function prompt(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Operation blocked behind another workspace stream')), 1000); })]); }
  finally { clearTimeout(timer); }
}
async function read(stream) { const parts = []; for await (const part of stream) parts.push(part); return Buffer.concat(parts); }

(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-concurrency-'));
  let store;
  const gates = [];
  const realNow = Date.now;
  try {
    const options = { root, privateRootConfirmed: true, maxTotalBytes: 12, maxOwnerBytes: 12, maxWorkspaceBytes: 4, workspaceTtlMs: 10000, artifactTtlMs: 10000 };
    store = await RenderArtifactStore.open(options);
    const reserve = async (owner = 'owner') => {
      const jobId = crypto.randomUUID();
      const result = await store.reserve({ owner, jobId, inputs: [{ sizeBytes: 1, sha256: sha('i') }], maxOutputBytes: 3 });
      return { id: result.id, owner, jobId };
    };
    const a = await reserve();
    await store.writeInput(a, 0, Readable.from([Buffer.from('i')]));
    const wa = await store.acquireWorker(a);
    await store.publishOutput(a, wa, { stream: Readable.from([Buffer.from('aaa')]) });
    await store.releaseWorker(a, wa);
    const b = await reserve();
    await store.writeInput(b, 0, Readable.from([Buffer.from('i')]));
    const wb = await store.acquireWorker(b);
    const c = await reserve();
    const output = gated(Buffer.from('bbb')), input = gated(Buffer.from('i'));
    gates.push(output, input);
    const publishing = store.publishOutput(b, wb, { stream: output.stream });
    const writing = store.writeInput(c, 0, input.stream);
    await Promise.all([output.started, input.started]);

    assert.equal((await prompt(store.status(a))).published, true);
    assert.deepEqual(await read(await prompt(store.openArtifactStream(a))), Buffer.from('aaa'));
    await assert.rejects(prompt(store.remove(c)), { code: 'WORKSPACE_BUSY' });
    await assert.rejects(prompt(store.acquireWorker(c)), { code: 'WORKSPACE_BUSY' });
    await assert.rejects(prompt(store.releaseWorker(b, wb)), { code: 'WORKSPACE_BUSY' });
    await assert.rejects(prompt(store.publishOutput(b, wb, { stream: Readable.from([Buffer.from('x')]) })), { code: 'WORKSPACE_BUSY' });
    await assert.rejects(prompt(store.writeInput(c, 0, Readable.from([Buffer.from('i')]))), { code: 'WORKSPACE_BUSY' });
    await assert.rejects(prompt(reserve()), { code: 'LIMIT_EXCEEDED' });
    await assert.rejects(prompt(store.close()), { code: 'WORKSPACE_BUSY' });
    const held = await store.openArtifactStream(a);
    Date.now = () => realNow() + 20000;
    assert.equal(await prompt(store.cleanup()), 0, 'active workers, writers and readers protect expired workspaces');
    await assert.rejects(prompt(store.remove(a)), { code: 'WORKSPACE_BUSY' });
    Date.now = realNow;
    const closed = once(held, 'close'); held.destroy(); await closed;
    output.finish(); input.finish();
    await Promise.all([publishing, writing]);
    await store.releaseWorker(b, wb);
    assert.deepEqual(await read(await store.openArtifactStream(b)), Buffer.from('bbb'));

    // A failed stream must relinquish its writer admission and preserve the
    // full reservation; the owner may then release its still-valid worker.
    const wc = await store.acquireWorker(c);
    await assert.rejects(store.publishOutput(c, wc, { stream: Readable.from([Buffer.from('too large')]) }), { code: 'SIZE_MISMATCH' });
    assert.equal((await store.status(c)).reservedBytes, 4);
    // Saturate the real mutation queue behind a deterministic test barrier.
    // An authenticated worker completion is admitted exactly once, while forged
    // capabilities and arbitrary cleanup calls cannot bypass the public cap.
    const barrier = deferred();
    const blocked = store._run(() => barrier.promise);
    const queued = Array.from({ length: 127 }, () => store.status(c));
    assert.equal(store.pending, 128);
    await assert.rejects(store.cleanup(), { code: 'STORE_BUSY' });
    await assert.rejects(store.releaseWorker(c, Object.freeze({})), { code: 'INVALID_CAPABILITY' });
    await assert.rejects(store.releaseWorker({ ...c, owner: 'wrong-owner' }, wc), { code: 'NOT_FOUND' });
    const releasing = store.releaseWorker(c, wc);
    assert.strictEqual(store.releaseWorker(c, wc), releasing);
    assert.equal(store.pending, 129, 'only one valid worker completion bypasses admission');
    assert.equal(JSON.parse(await fs.readFile(path.join(root, c.id, 'worker.json'), 'utf8')).released, false, 'worker remains retained until release marker commits');
    barrier.resolve();
    await Promise.all([blocked, ...queued, releasing]);
    assert.equal((await store.status(c)).workerActive, false);
    await store.remove(c);
    await store.close(); store = null;

    // Small successful jobs reclaim maximum-output headroom only after their
    // publication commits, and recovery derives the same charge from receipts.
    const quotaRoot = path.join(root, 'quota');
    const quotaOptions = { root: quotaRoot, privateRootConfirmed: true, maxTotalBytes: 12, maxOwnerBytes: 12, maxWorkspaceBytes: 6 };
    store = await RenderArtifactStore.open(quotaOptions);
    const published = [];
    async function smallJob() {
      const owner = 'quota-owner', jobId = crypto.randomUUID();
      const reserved = await store.reserve({ owner, jobId, inputs: [{ sizeBytes: 1, sha256: sha('i') }], maxOutputBytes: 5 });
      const request = { id: reserved.id, owner, jobId };
      assert.equal(reserved.reservedBytes, 6);
      await store.writeInput(request, 0, Readable.from([Buffer.from('i')]));
      const worker = await store.acquireWorker(request);
      const done = await store.publishOutput(request, worker, { stream: Readable.from([Buffer.from('o')]) });
      assert.equal(done.reservedBytes, 2);
      await store.releaseWorker(request, worker);
      published.push(request);
    }
    for (let i = 0; i < 4; i++) await smallJob();
    await store.close();
    store = await RenderArtifactStore.open(quotaOptions);
    for (const request of published) assert.equal((await store.status(request)).reservedBytes, 2);
    await assert.rejects(store.reserve({ owner: 'quota-owner', jobId: crypto.randomUUID(), inputs: [{ sizeBytes: 1, sha256: sha('i') }], maxOutputBytes: 5 }), { code: 'LIMIT_EXCEEDED' });
    await store.remove(published.shift());
    await smallJob();
    // A stalled download leaves the store/lock usable after bounded failure.
    const stalled = await store.openArtifactStream(published[0]);
    await assert.rejects(store.close(), { code: 'WORKSPACE_BUSY' });
    await fs.stat(path.join(quotaRoot, '.owner-lock'));
    assert.equal((await store.status(published[0])).published, true);
    const stalledClosed = once(stalled, 'close'); stalled.destroy(); await stalledClosed;

    // Normal shutdown destroys the HTTP socket before its underlying reader's
    // asynchronous close event. close() drains that event while blocking reads.
    const download = await store.openArtifactStream(published[0]);
    const closing = store.close();
    const rejectedRead = assert.rejects(store.openArtifactStream(published[0]), { code: 'STORE_CLOSED' });
    setTimeout(() => download.destroy(), 25);
    await closing;
    assert.equal(download.closed, true);
    await rejectedRead;
    await assert.rejects(fs.stat(path.join(quotaRoot, '.owner-lock')), { code: 'ENOENT' });
    store = null;
    console.log('render-artifact-stream-concurrency tests passed');
  } finally {
    Date.now = realNow;
    for (const gate of gates) gate.finish();
    if (store) await store.close().catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

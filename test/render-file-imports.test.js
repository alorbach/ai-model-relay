'use strict';
const assert = require('assert');
const fs = require('fs').promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Readable, PassThrough } = require('stream');
const { createRenderUploadRoutes } = require('../src/render-upload-routes');
const { RenderStorageBudget } = require('../src/render-storage-budget');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const origin = 'https://render.example';
const otherOrigin = 'https://other.example';
const tick = () => new Promise(resolve => setImmediate(resolve));
async function waitFor(test) {
  for (let i = 0; i < 100; i++) {
    try { if (await test()) return; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Condition did not become true');
}

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'render-file-imports-'));
  const opened = new Set();
  let token = 'paired';
  const security = {
    normalizeOrigin: value => [origin, otherOrigin].includes(value) ? value : '',
    validateBridgeToken: (value, credential) => [origin, otherOrigin].includes(value) && credential === token,
  };
  function make(name, extra = {}, storageBudget) {
    const root = path.join(temporary, name);
    const routes = createRenderUploadRoutes({ config: { enabled: true, privateRootConfirmed: true, root, ...extra }, security, requirePairing: () => '', storageBudget });
    opened.add(routes);
    return { root, routes, import: input => routes.fileImports.import({ origin, token, ...input }) };
  }
  async function close(routes) { await routes.close(); opened.delete(routes); }
  async function noUploads(root) { assert(!(await fs.readdir(root)).some(name => /^[0-9a-f-]{36}$/.test(name)), 'Failed import must remove all payloads'); }
  function input(bytes, extra = {}) { return { totalBytes: bytes.length, sha256: sha(bytes), stream: Readable.from([bytes]), ...extra }; }
  try {
    const owner = make('owner');
    const bytes = Buffer.alloc(1024 * 1024 + 37, 65);
    // Large fragmented sources cross the fixed 1-MiB boundary with exact bytes.
    const snapshot = await owner.import(input(bytes, { stream: Readable.from([bytes.subarray(0, 13), bytes.subarray(13)]) }));
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.totalBytes, bytes.length);
    assert.equal(snapshot.chunkBytes, 1024 * 1024);
    assert.equal(snapshot.nextChunk, 2);
    const lease = await owner.routes.blenderUploads.pin({ id: snapshot.id, origin, token });
    const stream = await lease.open();
    const hash = crypto.createHash('sha256');
    for await (const piece of stream) hash.update(piece);
    assert.equal(hash.digest('hex'), sha(bytes));
    await lease.release();
    await assert.rejects(owner.routes.blenderUploads.pin({ id: snapshot.id, origin: otherOrigin, token }), error => error.code === 'NOT_FOUND');
    token = 'new-token';
    await assert.rejects(owner.routes.blenderUploads.pin({ id: snapshot.id, origin, token }), error => error.code === 'NOT_FOUND');
    token = 'paired';
    await close(owner.routes);

    const denied = make('denied');
    for (const invalid of [{ token: 'wrong' }, { origin: otherOrigin + '/path' }, { token: ' paired' }]) await assert.rejects(denied.import(input(Buffer.from('abc'), invalid)), error => error.code === 'NOT_FOUND');
    await assert.rejects(denied.import(input(Buffer.from('abc'), { sha256: undefined })), error => error.code === 'INVALID_ARGUMENT');
    await assert.rejects(fs.access(denied.root), error => error.code === 'ENOENT');
    await close(denied.routes);

    const failures = make('failures');
    for (const declared of [2, 4]) {
      await assert.rejects(failures.import(input(Buffer.from('abc'), { totalBytes: declared })), error => error.code === 'CHUNK_SIZE');
      await noUploads(failures.root);
    }
    await assert.rejects(failures.import(input(Buffer.from('abc'), { sha256: sha('different') })), error => error.code === 'UPLOAD_HASH');
    await noUploads(failures.root);
    const failed = new PassThrough();
    const disconnected = failures.import(input(Buffer.from('abc'), { stream: failed }));
    await waitFor(async () => (await fs.readdir(failures.root)).some(name => /^[0-9a-f-]{36}$/.test(name)));
    failed.write(Buffer.from('a'));
    failed.destroy(Object.assign(new Error('Disconnected'), { code: 'ECONNRESET' }));
    await assert.rejects(disconnected, error => error.code === 'ECONNRESET');
    await noUploads(failures.root);

    const revoked = new PassThrough();
    const revocation = failures.import(input(Buffer.from('abc'), { stream: revoked }));
    await waitFor(async () => (await fs.readdir(failures.root)).some(name => /^[0-9a-f-]{36}$/.test(name)));
    token = 'replacement';
    revoked.end('abc');
    await assert.rejects(revocation, error => error.code === 'NOT_FOUND');
    token = 'paired';
    await noUploads(failures.root);

    const controller = new AbortController();
    const slow = new PassThrough();
    const aborted = failures.import(input(Buffer.from('abc'), { stream: slow, signal: controller.signal }));
    await waitFor(async () => (await fs.readdir(failures.root)).some(name => /^[0-9a-f-]{36}$/.test(name)));
    controller.abort();
    await assert.rejects(aborted, error => error.code === 'UPLOAD_ABORTED');
    assert(slow.destroyed);
    await noUploads(failures.root);
    const alreadyAborted = new AbortController(); alreadyAborted.abort();
    await assert.rejects(failures.import(input(Buffer.from('abc'), { signal: alreadyAborted.signal })), error => error.code === 'UPLOAD_ABORTED');
    await tick(); // Observe scheduled stream errors after immediate cancellation.
    await noUploads(failures.root);
    await close(failures.routes);

    const budget = new RenderStorageBudget({ maxTotalBytes: 4 });
    const shared = make('shared', { maxFileBytes: 4, maxPrincipalBytes: 4, maxConcurrentRequests: 2 }, budget);
    budget.initializeWith(() => shared.routes.initializeStorage());
    let sourceReads = 0;
    const first = new PassThrough();
    const hold = shared.import({ totalBytes: 3, sha256: sha('abc'), stream: first });
    await waitFor(() => budget.total() === 3);
    const unread = new Readable({ read() { sourceReads++; this.push(Buffer.from('xy')); this.push(null); } });
    await assert.rejects(shared.import({ totalBytes: 2, sha256: sha('xy'), stream: unread }), error => error.code === 'LIMIT_EXCEEDED');
    assert.equal(sourceReads, 0, 'Quota must be reserved before reading');
    first.destroy(new Error('Cancel held import'));
    await assert.rejects(hold);
    assert.equal(budget.total(), 0);
    await noUploads(shared.root);
    await shared.import(input(Buffer.from('abcd')));
    assert.equal(budget.total(), 4);
    await close(shared.routes);

    const admission = make('admission', { maxConcurrentRequests: 1 });
    const awaiting = new PassThrough();
    const held = admission.import(input(Buffer.from('abc'), { stream: awaiting }));
    held.catch(() => {});
    await assert.rejects(admission.import(input(Buffer.from('abc'))), error => error.code === 'STORE_BUSY');
    await waitFor(async () => (await fs.readdir(admission.root)).some(name => /^[0-9a-f-]{36}$/.test(name)));
    await close(admission.routes);
    await assert.rejects(held, error => error.code === 'STORE_CLOSED');
    assert(awaiting.destroyed);
    await noUploads(admission.root);
    await assert.rejects(fs.access(path.join(admission.root, '.owner-lock')), error => error.code === 'ENOENT');
    await assert.rejects(admission.import(input(Buffer.from('abc'))), error => error.code === 'STORE_CLOSED');

    const delayedDestroy = make('delayed-destroy');
    let destroyCallback;
    const custom = new Readable({ read() {}, destroy(_error, callback) { destroyCallback = callback; } });
    const pending = delayedDestroy.import(input(Buffer.from('abc'), { stream: custom }));
    pending.catch(() => {});
    await waitFor(async () => (await fs.readdir(delayedDestroy.root)).some(name => /^[0-9a-f-]{36}$/.test(name)));
    await close(delayedDestroy.routes);
    await assert.rejects(pending, error => error.code === 'STORE_CLOSED');
    await noUploads(delayedDestroy.root);
    destroyCallback();
    await tick();

    const timeout = make('timeout', { uploadTimeoutMs: 20 });
    const keepAlive = setInterval(() => {}, 1000);
    try {
      await assert.rejects(timeout.import(input(Buffer.from('abc'), { stream: new PassThrough() })), error => error.code === 'UPLOAD_TIMEOUT');
      await noUploads(timeout.root);
    } finally { clearInterval(keepAlive); await close(timeout.routes); }
    console.log('Render file import capability tests passed');
  } finally {
    await Promise.allSettled([...opened].map(close));
    await fs.rm(temporary, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

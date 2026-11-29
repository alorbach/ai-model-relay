'use strict';
const assert = require('assert');
const fs = require('fs').promises;
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { PassThrough, Readable } = require('stream');
const { createRenderUploadRoutes } = require('../src/render-upload-routes');
const { RenderUploadStore } = require('../src/render-upload-store');
const { RenderStorageBudget } = require('../src/render-storage-budget');
const { receiveMultipartUpload } = require('../src/multipart-render-upload');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const origin = 'https://render.example';
const owner = { origin, principal: 'pairing:test' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check) { for (let i = 0; i < 200; i++) { if (await check()) return; await sleep(5); } assert.fail('Condition did not become true'); }
function multipart(bytes) {
  const boundary = '----RelayTtlTest';
  const prefix = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n${JSON.stringify({ total_bytes: bytes.length, sha256: hash(bytes) })}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="test.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const body = Buffer.concat([prefix, bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  return { prefix, body, headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length } };
}

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'render-import-ttl-'));
  let routes;
  let store;
  let server;
  try {
    // A live stalled URL/file import remains charged after its 1-ms TTL, even
    // while another admission runs the shared ledger's cleanup. Expiry still
    // rejects continuation and does not poison later admissions after rollback.
    let ttl = 1;
    const budget = new RenderStorageBudget({ maxTotalBytes: 4 });
    const root = path.join(temporary, 'file');
    routes = createRenderUploadRoutes({ config: { enabled: true, root, privateRootConfirmed: true, maxConcurrentRequests: 2 },
      security: { normalizeOrigin: value => value === origin ? origin : '', validateBridgeToken: (value, token) => value === origin && token === 'paired' },
      requirePairing: () => '', storageBudget: budget, getStorageSettings: () => ({ retention_ms: ttl }) });
    budget.initializeWith(() => routes.initializeStorage());
    const source = new PassThrough();
    const declaration = { origin, token: 'paired', totalBytes: 3, sha256: hash('abc') };
    const pending = routes.fileImports.import({ ...declaration, stream: source });
    pending.catch(() => {});
    await waitFor(() => budget.total() === 3);
    await sleep(25);
    await budget.prepareReservation();
    assert.equal(budget.total(), 3, 'Cleanup cannot free an active import reservation');
    assert.equal((await fs.readdir(root)).filter(name => /^[0-9a-f-]{36}$/.test(name)).length, 1);
    await assert.rejects(routes.fileImports.import({ ...declaration, totalBytes: 2, sha256: hash('xy'), stream: Readable.from([Buffer.from('xy')]) }), error => error.code === 'LIMIT_EXCEEDED');
    source.end('abc');
    await assert.rejects(pending, error => error.code === 'UPLOAD_EXPIRED');
    assert.equal(budget.total(), 0);
    ttl = 60000;
    const next = await routes.fileImports.import({ ...declaration, stream: Readable.from([Buffer.from('abc')]) });
    assert.equal(next.complete, true, 'Expired rollback must leave imports available');
    await routes.close(); routes = undefined;

    // The same store hold protects multipart ingestion on an actual socket.
    // Timed sweeps and concurrent prepareReservation both encounter an expired
    // incomplete upload, then a disconnect must delete it and release quota.
    ttl = 1;
    const multipartBudget = new RenderStorageBudget({ maxTotalBytes: 4 });
    multipartBudget.initializeWith(async () => {});
    store = await RenderUploadStore.open({ root: path.join(temporary, 'multipart'), storageBudget: multipartBudget, getTtlMs: () => ttl });
    let finishRequest;
    const finished = new Promise(resolve => { finishRequest = resolve; });
    server = http.createServer(async (req, res) => {
      const abort = new AbortController();
      req.once('aborted', () => abort.abort());
      try { await receiveMultipartUpload({ req, store, owner, signal: abort.signal }); finishRequest(new Error('Unexpected completed transfer')); res.end('{}'); }
      catch (error) { finishRequest(error); if (!res.destroyed) res.end('{}'); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const form = multipart(Buffer.from('abc'));
    const client = http.request({ hostname: '127.0.0.1', port: server.address().port, method: 'POST', headers: form.headers });
    client.on('error', () => {});
    client.write(form.prefix);
    let sweeping = false;
    const sweep = setInterval(() => { if (!sweeping) { sweeping = true; store.cleanup().finally(() => { sweeping = false; }); } }, 2);
    try {
      await waitFor(() => store.entries.size === 1);
      await sleep(25);
      await multipartBudget.prepareReservation();
      assert.equal(store.entries.size, 1);
      assert.equal(multipartBudget.total(), 3);
      const entry = [...store.entries.values()][0];
      assert(entry.importing, 'Multipart must retain its import hold');
      assert(entry.expiresAt <= Date.now());
      await assert.rejects(store.create({ ...owner, totalBytes: 2, sha256: hash('xy') }), error => error.code === 'LIMIT_EXCEEDED');
      client.destroy();
      const failure = await finished;
      assert(['ECONNRESET', 'UPLOAD_ABORTED'].includes(failure.code), failure.stack);
      assert.equal(store.entries.size, 0);
      assert.equal(multipartBudget.total(), 0);
    } finally { clearInterval(sweep); client.destroy(); }
    ttl = 60000;
    const freshForm = multipart(Buffer.from('abc'));
    const fresh = Readable.from([freshForm.body]);
    fresh.headers = Object.fromEntries(Object.entries(freshForm.headers).map(([key, value]) => [key.toLowerCase(), String(value)]));
    const completed = await receiveMultipartUpload({ req: fresh, store, owner });
    assert.equal(completed.complete, true);
    assert.equal(store.entries.get(completed.id).importing, false);
    await store.remove({ ...owner, id: completed.id });

    // Holds never relax owner, completion or job-lease checks. Failed release
    // retains the hold and reservation until explicit successful rollback.
    const held = await store.createImport({ ...owner, totalBytes: 3, sha256: hash('abc') });
    const request = { ...owner, id: held.id };
    await assert.rejects(store.finishImport({ ...request, principal: 'other' }, { rollback: true }), error => error.code === 'NOT_FOUND');
    await assert.rejects(store.remove(request), error => error.code === 'UPLOAD_BUSY');
    await assert.rejects(store.close(), error => error.code === 'UPLOAD_BUSY');
    await assert.rejects(store.finishImport(request), error => error.code === 'UPLOAD_INCOMPLETE');
    await store.putChunk({ ...request, index: 0, size: 3, sha256: hash('abc'), stream: Readable.from([Buffer.from('abc')]) });
    await store.finalize(request);
    const capability = await store.createJobCapability();
    await store.pin(request, capability);
    await assert.rejects(store.finishImport(request, { rollback: true }), error => error.code === 'UPLOAD_PINNED');
    assert.equal(multipartBudget.total(), 3);
    assert(store.entries.get(held.id).importing);
    await store.releaseLease(request, capability);
    await assert.rejects(store.finishImport(request, { validate: () => { throw Object.assign(new Error('Revoked'), { code: 'NOT_FOUND' }); } }), error => error.code === 'NOT_FOUND');
    assert(store.entries.get(held.id).importing, 'Release-point revocation must retain rollback protection');
    await store.finishImport(request, { rollback: true });
    assert.equal(multipartBudget.total(), 0);

    // A failed tombstone removal keeps its import hold and reservation. Both
    // explicit owner rollback and the shared cleanup sweep can retry it without
    // opening the entry to ordinary reads, writes, wrong owners or quota reuse.
    for (const retry of ['rollback', 'cleanup']) {
      const imported = await store.createImport({ ...owner, totalBytes: 3, sha256: hash('abc') });
      const active = { ...owner, id: imported.id };
      const tombstone = path.join(store.root, `.deleted-${imported.id}`);
      const originalRm = fs.rm;
      let removalAttempts = 0;
      fs.rm = async (target, options) => {
        if (target === tombstone) {
          removalAttempts++;
          throw Object.assign(new Error('Injected tombstone removal error'), { code: 'EIO' });
        }
        return originalRm(target, options);
      };
      try {
        await assert.rejects(store.finishImport(active, { rollback: true }), error => error.code === 'EIO');
        assert.equal(removalAttempts, 1);
        assert.equal(multipartBudget.total(), 3);
        assert.equal(store.entries.get(imported.id).deleting, true);
        assert.equal(store.entries.get(imported.id).importing, true);
        await fs.access(tombstone);
        await assert.rejects(fs.access(path.join(store.root, imported.id)), error => error.code === 'ENOENT');
        await assert.rejects(store.status(active), error => error.code === 'NOT_FOUND');
        await assert.rejects(store.finishImport({ ...active, principal: 'other' }, { rollback: true }), error => error.code === 'NOT_FOUND');
        // Persistent failure stays visible and must not erase the reservation.
        await assert.rejects(store.cleanup(), error => error.code === 'EIO');
        assert.equal(removalAttempts, 2);
        assert.equal(multipartBudget.total(), 3);
        assert(store.entries.get(imported.id).importing);
      } finally { fs.rm = originalRm; }
      if (retry === 'rollback') await store.finishImport(active, { rollback: true });
      else await multipartBudget.prepareReservation();
      assert.equal(store.entries.size, 0);
      assert.equal(multipartBudget.total(), 0);
      await assert.rejects(fs.access(tombstone), error => error.code === 'ENOENT');
    }
    console.log('Render import TTL race tests passed');
  } finally {
    if (routes) await routes.close();
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    if (store) await store.close();
    await fs.rm(temporary, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

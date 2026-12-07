'use strict';
const assert = require('assert');
const http = require('http');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { Readable, PassThrough } = require('stream');
const { createRenderUploadRoutes } = require('../src/render-upload-routes');
const { createRenderUrlImportRoutes } = require('../src/render-url-import-routes');
const { createHttpsUrlDownloader } = require('../src/safe-https-download');
const { RenderStorageBudget } = require('../src/render-storage-budget');
const { RenderUploadStore } = require('../src/render-upload-store');
const { createServer } = require('../src/server');

const origin = 'https://render.example';
const otherOrigin = 'https://other.example';
const prefix = '/v1/relay/render/import-url';
const uploadsPrefix = '/v1/relay/render/uploads';
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
async function waitFor(check) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Integration condition did not become true');
}

// Inject only DNS and HTTPS transport into the real downloader. Both the
// controller wrapper and production createServer dispatcher use real storage.
async function start(root, extra = {}, maximum = 8 * 1024 ** 2, dispatcher = false) {
  let token = 'paired';
  const security = {
    MAX_BODY_BYTES: 12 * 1024 ** 2, isLocalAddress: () => true,
    normalizeOrigin: value => [origin, otherOrigin].includes(value) ? value : '',
    getPairing: value => [origin, otherOrigin].includes(value) ? {} : null,
    validateBridgeToken: (value, credential) => [origin, otherOrigin].includes(value) && credential === token,
  };
  const requirePairing = (req, res) => {
    const value = req.headers.origin;
    if (security.validateBridgeToken(value, req.headers['x-alorbach-bridge-token'])) return value;
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end('{"success":false}');
    return '';
  };
  const config = { enabled: true, privateRootConfirmed: true, root, maxFileBytes: 4 * 1024 ** 2, maxConcurrentRequests: 4, ...extra };
  const budget = new RenderStorageBudget({ maxTotalBytes: maximum });
  const uploads = createRenderUploadRoutes({ config, security, requirePairing, storageBudget: budget });
  budget.initializeWith(() => uploads.initializeStorage());
  const replies = [];
  const requests = [];
  const download = createHttpsUrlDownloader({
    lookup: async () => [{ address: '93.184.215.14', family: 4 }],
    request(options, callback) {
      requests.push(options);
      const request = new EventEmitter();
      request.setTimeout = () => {};
      request.destroy = error => { request.destroyed = true; if (error) request.emit('error', error); };
      request.end = () => queueMicrotask(() => {
        const socket = new EventEmitter();
        socket.authorized = true;
        socket.remoteAddress = '93.184.215.14';
        request.emit('socket', socket);
        socket.emit('secureConnect');
        if (request.destroyed) return;
        const reply = replies.shift();
        assert(reply, 'Unexpected outbound download');
        const incoming = reply.stream || Readable.from(reply.fragments || [reply.bytes], { objectMode: false });
        incoming.statusCode = 200;
        incoming.headers = { 'content-length': String(reply.length ?? reply.bytes.length) };
        incoming.complete = reply.complete ?? true;
        callback(incoming);
      });
      return request;
    },
  });
  const urls = createRenderUrlImportRoutes({ config, security, requirePairing, uploads: uploads.fileImports, download });
  const server = dispatcher ? createServer({ security, renderUploads: config, renderUrlDownload: download, backends: {}, statusCache: {}, backgroundRefresh: false }) : http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (!await urls.handle(req, res, url) && !await uploads.handle(req, res, url)) { res.writeHead(404); res.end('{}'); }
    } catch (error) { res.destroy(error); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  function request(route, body, headers = {}, method = 'POST') {
    const payload = body === undefined ? '' : JSON.stringify(body);
    let client;
    const result = new Promise((resolve, reject) => {
      client = http.request({ hostname: '127.0.0.1', port: server.address().port, path: route, method, agent: false, headers: {
        Origin: origin, 'X-Alorbach-Bridge-Token': token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers,
      } }, res => {
        const chunks = [];
        res.on('data', bytes => chunks.push(bytes));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') }));
        res.on('error', reject);
      });
      client.on('error', reject);
      client.end(payload);
    });
    return { client, result };
  }
  return {
    uploads, urls, budget, replies, requests, request,
    rotateToken: () => { token = 'replacement'; },
    import: (bytes, headers) => request(prefix, { url: 'https://download.example/file.bin', sha256: sha(bytes) }, headers).result,
    closeRenderUploads: () => dispatcher ? server.closeRenderUploads() : urls.close().then(() => uploads.close()),
    close: async () => { if (dispatcher) await server.closeRenderUploads(); await urls.close(); await uploads.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); },
  };
}
async function payloadDirectories(root) {
  return (await fs.readdir(root)).filter(name => /^[0-9a-f-]{36}$/.test(name));
}

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'url-import-integration-'));
  const opened = [];
  async function make(name, extra, maximum, dispatcher) {
    const root = path.join(temporary, name);
    const app = await start(root, extra, maximum, dispatcher);
    opened.push(app);
    return { app, root };
  }
  try {
    const { app, root } = await make('owner');
    const bytes = crypto.randomBytes(1024 ** 2 + 137);
    app.replies.push({ bytes, fragments: [bytes.subarray(0, 17), bytes.subarray(17, 1024 ** 2 - 5), bytes.subarray(1024 ** 2 - 5)] });
    assert.equal((await app.import(bytes, { 'X-Alorbach-Bridge-Token': 'wrong' })).status, 403);
    assert.equal(app.requests.length, 0, 'Unauthenticated request must not download');
    const imported = await app.import(bytes);
    assert.equal(imported.status, 201);
    const upload = imported.body.upload;
    assert.equal(upload.complete, true);
    assert.equal(upload.totalBytes, bytes.length);
    assert.equal(upload.receivedBytes, bytes.length);
    assert.equal(upload.sha256, sha(bytes));
    assert.equal(upload.chunkBytes, 1024 ** 2);
    assert.equal(upload.nextChunk, 2);
    assert.equal(app.budget.total(), bytes.length);
    assert.equal((await app.request(`${uploadsPrefix}/${upload.id}`, undefined, {}, 'GET').result).status, 200);
    assert.equal((await app.request(`${uploadsPrefix}/${upload.id}`, undefined, { Origin: otherOrigin }, 'GET').result).status, 404);
    const lease = await app.uploads.blenderUploads.pin({ id: upload.id, origin, token: 'paired' });
    try {
      const pieces = [];
      for await (const piece of await lease.open()) pieces.push(piece);
      assert.deepEqual(Buffer.concat(pieces), bytes, 'Committed chunks must reconstruct the complete source');
    } finally { await lease.release(); }
    app.rotateToken();
    assert.equal((await app.request(`${uploadsPrefix}/${upload.id}`, undefined, {}, 'GET').result).status, 404, 'Re-pairing must not inherit an upload');
    assert.deepEqual(await payloadDirectories(root), [upload.id]);
    assert(!Object.keys(app.requests[0].headers).some(name => /token|authorization|cookie|origin/i.test(name)), 'Pairing credentials must remain local');

    const failures = await make('failures');
    for (const reply of [
      { bytes: Buffer.from('bad') },
      { bytes: Buffer.from('ab'), length: 3 },
      { bytes: Buffer.from('abcd'), length: 3 },
      { bytes: Buffer.from('abc'), complete: false },
    ]) {
      failures.app.replies.push(reply);
      const result = await failures.app.import(Buffer.from('abc'));
      assert.equal(result.status, reply.bytes.toString() === 'bad' ? 400 : 413);
      assert.equal(result.body.code, reply.bytes.toString() === 'bad' ? 'upload_hash' : 'import_size');
      assert.equal(failures.app.budget.total(), 0);
      assert.deepEqual(await payloadDirectories(failures.root), [], 'Hash/length/completion failure must remove all staged chunks');
    }

    const quota = await make('quota', { maxFileBytes: 4, maxPrincipalBytes: 4 }, 4);
    const heldSource = new PassThrough();
    quota.app.replies.push({ bytes: Buffer.from('abc'), stream: heldSource });
    const held = quota.app.import(Buffer.from('abc'));
    await waitFor(() => quota.app.budget.total() === 3);
    let reads = 0;
    const unread = new Readable({ read() { reads++; this.push(Buffer.from('xy')); this.push(null); } });
    quota.app.replies.push({ bytes: Buffer.from('xy'), stream: unread });
    const denied = await quota.app.import(Buffer.from('xy'));
    assert.equal(denied.status, 429);
    assert.equal(denied.body.code, 'upload_quota');
    assert.equal(reads, 0, 'Reserve full shared quota before reading remote bytes');
    assert.equal(quota.app.budget.total(), 3);
    heldSource.destroy(new Error('Remote disconnected'));
    assert.equal((await held).status, 502);
    assert.equal(quota.app.budget.total(), 0);
    assert.deepEqual(await payloadDirectories(quota.root), []);
    quota.app.replies.push({ bytes: Buffer.from('abcd') });
    assert.equal((await quota.app.import(Buffer.from('abcd'))).status, 201, 'Rollback must make the full budget reusable');
    assert.equal(quota.app.budget.total(), 4);

    for (const kind of ['disconnect', 'shutdown']) {
      const abort = await make(kind);
      const source = new PassThrough();
      abort.app.replies.push({ bytes, stream: source });
      const pending = abort.app.request(prefix, { url: 'https://download.example/file.bin', sha256: sha(bytes) });
      // Observe a disconnected client's expected rejection immediately.
      pending.result.catch(() => {});
      source.write(bytes.subarray(0, 1024 ** 2));
      await waitFor(async () => {
        const ids = await payloadDirectories(abort.root).catch(() => []);
        if (!ids.length) return false;
        return (await fs.readdir(path.join(abort.root, ids[0]))).some(name => name.endsWith('.chunk'));
      });
      if (kind === 'disconnect') {
        pending.client.destroy();
        await assert.rejects(pending.result);
        await waitFor(() => abort.app.budget.total() === 0);
      } else {
        await abort.app.urls.close();
        assert.equal((await pending.result).status, 408);
        assert.equal(abort.app.budget.total(), 0, 'close must await storage rollback');
      }
      assert(source.destroyed, 'Cancellation must destroy the remote response');
      assert.deepEqual(await payloadDirectories(abort.root), []);
    }
    // Verify the production dispatcher supplies its own fileImports capability,
    // authenticates before download and drains URL transactions before closing
    // its upload store. No wrapper controller handles these requests.
    const dispatched = await make('server-dispatcher', {}, undefined, true);
    dispatched.app.replies.push({ bytes });
    assert.equal((await dispatched.app.import(bytes, { 'X-Alorbach-Bridge-Token': 'wrong' })).status, 403);
    assert.equal(dispatched.app.requests.length, 0);
    const saved = await dispatched.app.import(bytes);
    assert.equal(saved.status, 201);
    assert.equal(saved.body.upload.complete, true);
    assert.equal(saved.body.upload.sha256, sha(bytes));
    assert.equal(saved.body.upload.receivedBytes, bytes.length);
    const savedId = saved.body.upload.id;
    assert.equal((await dispatched.app.request(`${uploadsPrefix}/${savedId}`, undefined, {}, 'GET').result).status, 200);
    assert.equal((await dispatched.app.request(`${uploadsPrefix}/${savedId}`, undefined, { Origin: otherOrigin }, 'GET').result).status, 404);
    dispatched.app.replies.push({ bytes: Buffer.from('bad') });
    const badHash = await dispatched.app.import(Buffer.from('abc'));
    assert.equal(badHash.status, 400);
    assert.equal(badHash.body.code, 'upload_hash');
    assert.deepEqual(await payloadDirectories(dispatched.root), [savedId]);
    // Test ownership after rotation before starting the shutdown case: changing
    // credentials during the import can legitimately fail it before shutdown.
    dispatched.app.rotateToken();
    assert.equal((await dispatched.app.request(`${uploadsPrefix}/${savedId}`, undefined, {}, 'GET').result).status, 404);
    const source = new PassThrough();
    dispatched.app.replies.push({ bytes, stream: source });
    const activeDownload = dispatched.app.import(bytes);
    activeDownload.catch(() => {});
    source.write(bytes.subarray(0, 1024 ** 2));
    await waitFor(async () => {
      const ids = await payloadDirectories(dispatched.root);
      for (const id of ids.filter(id => id !== savedId)) {
        if ((await fs.readdir(path.join(dispatched.root, id))).some(name => name.endsWith('.chunk'))) return true;
      }
      return false;
    });
    await dispatched.app.closeRenderUploads();
    assert.equal((await activeDownload).status, 408);
    assert(source.destroyed);
    assert.deepEqual(await payloadDirectories(dispatched.root), [savedId], 'Server shutdown must remove only the in-flight import');
    await assert.rejects(fs.access(path.join(dispatched.root, '.owner-lock')), error => error.code === 'ENOENT');
    const recovered = await RenderUploadStore.open({ root: dispatched.root });
    try {
      const owner = { id: savedId, origin, principal: `pairing:${sha('paired')}` };
      assert.equal((await recovered.status(owner)).complete, true);
      const chunks = [];
      for await (const chunk of await recovered.openReadStream(owner)) chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks), bytes, 'Production dispatch must commit the exact original bytes');
      assert.equal(recovered.entries.size, 1);
    } finally { await recovered.close(); }
    assert.equal((await dispatched.app.import(bytes)).status, 404);
    console.log('URL import integration tests passed');
  } finally {
    await Promise.allSettled(opened.map(app => app.close()));
    await fs.rm(temporary, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

'use strict';
const assert = require('assert');
const http = require('http');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { createRenderUploadRoutes } = require('../src/render-upload-routes');
const { RenderStorageBudget } = require('../src/render-storage-budget');
const { RenderUploadStore } = require('../src/render-upload-store');
const { MULTIPART_CHUNK_BYTES } = require('../src/multipart-render-upload');

const origin = 'https://render.example';
const otherOrigin = 'https://other.example';
const prefix = '/v1/relay/render/uploads';
const boundary = '----ControllerIntegrationBoundary';
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function envelope(bytes, metadata = { total_bytes: bytes.length, sha256: sha(bytes) }) {
  const header = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="blob.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  return { header, body: Buffer.concat([header, bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]) };
}
async function waitFor(check) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Controller integration condition did not become true');
}
async function directories(root) {
  try { return (await fs.readdir(root)).filter(name => /^[0-9a-f-]{36}$/.test(name)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
async function start(root, extra = {}, maximum = 8 * 1024 ** 2) {
  let token = 'paired';
  const security = {
    normalizeOrigin: value => [origin, otherOrigin].includes(value) ? value : '',
    getPairing: value => [origin, otherOrigin].includes(value) ? {} : null,
    validateBridgeToken: (value, credential) => [origin, otherOrigin].includes(value) && credential === token,
  };
  const requirePairing = (req, res) => {
    if (security.validateBridgeToken(req.headers.origin, req.headers['x-alorbach-bridge-token'])) return req.headers.origin;
    res.writeHead(403, { 'Content-Type': 'application/json' }); res.end('{"success":false}');
    return '';
  };
  const budget = new RenderStorageBudget({ maxTotalBytes: maximum });
  const routes = createRenderUploadRoutes({ config: { enabled: true, privateRootConfirmed: true, root, maxFileBytes: 4 * 1024 ** 2, maxConcurrentRequests: 4, ...extra }, security, requirePairing, storageBudget: budget });
  budget.initializeWith(() => routes.initializeStorage());
  const operations = new Set();
  const server = http.createServer((req, res) => {
    const operation = routes.handle(req, res, new URL(req.url, 'http://127.0.0.1')).then(handled => {
      if (!handled) { res.writeHead(404); res.end('{}'); }
    }).catch(error => res.destroy(error));
    operations.add(operation);
    operation.finally(() => operations.delete(operation));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  function request(route, body = Buffer.alloc(0), { headers = {}, method = 'POST', partial } = {}) {
    let client;
    const result = new Promise((resolve, reject) => {
      const fail = error => {
        error.requestContext = { method, route, partial, headers };
        reject(error);
      };
      client = http.request({ hostname: '127.0.0.1', port: server.address().port, path: route, method, agent: false, headers: {
        Origin: origin, 'X-Alorbach-Bridge-Token': token,
        'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length, ...headers,
      } }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') }));
        res.on('error', fail);
      });
      client.on('error', fail);
      if (partial !== undefined) {
        client.flushHeaders();
        if (partial) client.write(body.subarray(0, partial));
      }
      else client.end(body);
    });
    result.catch(() => {});
    return { client, result };
  }
  return {
    routes, budget, request, operations,
    rotate: () => { token = 'replacement'; },
    close: async () => { await routes.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await Promise.all([...operations]); },
  };
}

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'multipart-controller-integration-'));
  const opened = [];
  async function make(name, extra, maximum) {
    const root = path.join(temporary, name);
    const app = await start(root, extra, maximum);
    opened.push(app);
    return { app, root };
  }
  try {
    const { app, root } = await make('owner');
    const bytes = crypto.randomBytes(2 * MULTIPART_CHUNK_BYTES + 137);
    const { body } = envelope(bytes);
    // Send only headers for the deliberately rejected credential. Sending the
    // entire multi-MiB body races the server's required Connection: close and
    // can make Windows reset the socket before the 403 reaches the client.
    // The declared length stays real; authentication must reply without reading.
    assert.equal((await app.request(`${prefix}/multipart`, body, { partial: 0, headers: { 'X-Alorbach-Bridge-Token': 'wrong' } }).result).status, 403);
    await assert.rejects(fs.access(root), error => error.code === 'ENOENT', 'Authentication must precede storage creation');
    const uploaded = await app.request(`${prefix}/multipart`, body).result;
    assert.equal(uploaded.status, 201);
    const snapshot = uploaded.body.upload;
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.totalBytes, bytes.length);
    assert.equal(snapshot.receivedBytes, bytes.length);
    assert.equal(snapshot.sha256, sha(bytes));
    assert.equal(snapshot.chunkBytes, MULTIPART_CHUNK_BYTES);
    assert.equal(snapshot.nextChunk, 3);
    assert.equal(app.budget.total(), bytes.length);
    const status = await app.request(`${prefix}/${snapshot.id}`, undefined, { method: 'GET' }).result;
    assert.equal(status.status, 200);
    assert.deepEqual(status.body.upload, snapshot);
    assert.equal((await app.request(`${prefix}/${snapshot.id}`, undefined, { method: 'GET', headers: { Origin: otherOrigin } }).result).status, 404);
    const lease = await app.routes.blenderUploads.pin({ id: snapshot.id, origin, token: 'paired' });
    try {
      const chunks = [];
      for await (const chunk of await lease.open()) chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks), bytes);
    } finally { await lease.release(); }
    app.rotate();
    assert.equal((await app.request(`${prefix}/${snapshot.id}`, undefined, { method: 'GET' }).result).status, 404);

    const invalid = await make('invalid');
    for (const metadata of [
      { total_bytes: 3, sha256: sha('wrong') },
      { total_bytes: 2, sha256: sha('abc') },
      { total_bytes: 4, sha256: sha('abc') },
      { total_bytes: 3, sha256: sha('abc'), principal: 'forged' },
    ]) {
      const response = await invalid.app.request(`${prefix}/multipart`, envelope(Buffer.from('abc'), metadata).body).result;
      assert.equal(response.status, 400);
      assert.equal(response.body.code, metadata.sha256 === sha('wrong') ? 'upload_hash' : 'invalid_upload_request');
      assert.equal(invalid.app.budget.total(), 0);
      assert.deepEqual(await directories(invalid.root), []);
    }
    assert.equal((await invalid.app.request(`${prefix}/multipart?bridge_token=paired`, envelope(Buffer.from('abc')).body).result).status, 400);

    // The multipart HTTP route and server-only imports spend the same ledger.
    const quota = await make('quota', { maxFileBytes: 4, maxPrincipalBytes: 16 }, 4);
    const prior = await quota.app.routes.fileImports.import({ origin, token: 'paired', totalBytes: 3, sha256: sha('abc'), stream: Readable.from([Buffer.from('abc')]) });
    const denied = await quota.app.request(`${prefix}/multipart`, envelope(Buffer.from('xy')).body).result;
    assert.equal(denied.status, 429);
    assert.equal(denied.body.code, 'upload_quota');
    assert.equal(quota.app.budget.total(), 3);
    assert.deepEqual(await directories(quota.root), [prior.id]);
    assert.equal((await quota.app.request(`${prefix}/${prior.id}`, undefined, { method: 'DELETE' }).result).status, 200);
    assert.equal(quota.app.budget.total(), 0);
    assert.equal((await quota.app.request(`${prefix}/multipart`, envelope(Buffer.from('abcd')).body).result).status, 201);
    assert.equal(quota.app.budget.total(), 4);

    for (const kind of ['disconnect', 'close']) {
      const abort = await make(kind);
      const { body: pendingBody, header } = envelope(bytes);
      const pending = abort.app.request(`${prefix}/multipart`, pendingBody, { partial: header.length + MULTIPART_CHUNK_BYTES + 17 });
      await waitFor(async () => {
        const ids = await directories(abort.root);
        if (!ids.length) return false;
        return (await fs.readdir(path.join(abort.root, ids[0]))).some(name => name.endsWith('.chunk'));
      });
      assert.equal(abort.app.budget.total(), bytes.length, 'Reserve the entire source while only its first chunk is stored');
      if (kind === 'disconnect') {
        pending.client.destroy();
        await assert.rejects(pending.result);
        await waitFor(() => abort.app.budget.total() === 0 && abort.app.operations.size === 0);
      } else {
        await abort.app.routes.close();
        await assert.rejects(pending.result);
        assert.equal(abort.app.budget.total(), 0, 'Controller close must drain rollback before releasing the store');
        await assert.rejects(fs.access(path.join(abort.root, '.owner-lock')), error => error.code === 'ENOENT');
        // Recovery validates that shutdown left no payload, metadata or lock.
        const recovered = await RenderUploadStore.open({ root: abort.root });
        try { assert.equal(recovered.entries.size, 0); } finally { await recovered.close(); }
        assert.equal((await abort.app.request(`${prefix}/multipart`, envelope(Buffer.from('abc')).body).result).status, 404);
      }
      assert.deepEqual(await directories(abort.root), []);
    }
    console.log('Multipart controller integration tests passed');
  } finally {
    await Promise.allSettled(opened.map(app => app.close()));
    await fs.rm(temporary, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

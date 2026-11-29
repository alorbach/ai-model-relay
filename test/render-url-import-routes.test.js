'use strict';
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const { Readable } = require('stream');
const { createRenderUrlImportRoutes } = require('../src/render-url-import-routes');
const { createHttpsUrlDownloader } = require('../src/safe-https-download');
const prefix = '/v1/relay/render/import-url';
const origin = 'https://render.example';
const sha256 = crypto.createHash('sha256').update('abc').digest('hex');
const security = { normalizeOrigin: value => value === origin ? origin : '', getPairing: value => value === origin ? {} : null };
function requirePairing(req, res) {
  if (req.headers.origin === origin && req.headers['x-alorbach-bridge-token'] === 'paired') return origin;
  res.writeHead(403, { 'Content-Type': 'application/json' }); res.end('{"success":false}');
  return '';
}
async function start(options) {
  const routes = createRenderUrlImportRoutes({ security, requirePairing, ...options });
  const server = http.createServer(async (req, res) => {
    if (!(await routes.handle(req, res, new URL(req.url, 'http://127.0.0.1')))) { res.writeHead(404); res.end('{}'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, routes, close: async () => { await routes.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}
function request(server, value, headers = {}, method = 'POST', route = prefix) {
  const body = typeof value === 'string' ? value : JSON.stringify(value);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: route, method, agent: false, headers: { Origin: origin, 'X-Alorbach-Bridge-Token': 'paired', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers } }, res => {
      const chunks = [];
      res.on('data', bytes => chunks.push(bytes));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || '{}'), headers: res.headers }));
    });
    req.on('error', reject); req.end(body);
  });
}

(async () => {
  const valid = { url: 'https://example.com/file.bin', sha256 };
  let downloads = 0;
  let imports = 0;
  const options = {
    config: { enabled: true, maxFileBytes: 16 },
    download: async (url, input) => {
      downloads++;
      assert.equal(url, valid.url);
      assert.equal(input.maxBytes, 16);
      return input.consume({ stream: Readable.from([Buffer.from('abc')]), totalBytes: 3, signal: input.signal });
    },
    uploads: { import: async input => {
      imports++;
      assert.equal(input.origin, origin);
      assert.equal(input.token, 'paired');
      assert.equal(input.sha256, sha256);
      assert.equal(input.totalBytes, 3);
      const hash = crypto.createHash('sha256');
      for await (const bytes of input.stream) hash.update(bytes);
      assert.equal(hash.digest('hex'), sha256);
      return { id: 'owner-upload', complete: true };
    } },
  };
  assert.throws(() => createRenderUrlImportRoutes({ security, requirePairing, config: { enabled: true } }), /storage/);
  const disabled = await start({});
  try { assert.equal((await request(disabled.server, valid)).status, 404); } finally { await disabled.close(); }
  const active = await start(options);
  try {
    const good = await request(active.server, valid);
    assert.equal(good.status, 201);
    assert.deepEqual(good.body.upload, { id: 'owner-upload', complete: true });
    assert.equal(good.headers['access-control-allow-origin'], origin);
    for (const body of [{}, { url: valid.url }, { ...valid, token: 'paired' }, { ...valid, sha256: 'x' }, { ...valid, url: 1 }, [], null, '{bad', 'x'.repeat(12289)]) assert.equal((await request(active.server, body)).status, 400);
    for (const headers of [{ Origin: 'https://other.example' }, { 'X-Alorbach-Bridge-Token': '' }, { 'X-Alorbach-Bridge-Token': 'wrong' }]) assert.equal((await request(active.server, valid, headers)).status, 403);
    assert.equal((await request(active.server, valid, {}, 'POST', prefix + '?bridge_token=paired')).status, 400);
    assert.equal((await request(active.server, valid, {}, 'POST', prefix + '/x')).status, 400);
    assert.equal((await request(active.server, valid, {}, 'GET')).status, 405);
    assert.equal((await request(active.server, '', {}, 'OPTIONS')).status, 204);
    assert.equal((await request(active.server, '', { Origin: 'https://other.example' }, 'OPTIONS')).status, 403);
    assert.equal(downloads, 1);
    assert.equal(imports, 1);
  } finally { await active.close(); }

  // The actual downloader rejects a mixed DNS result before making any network
  // connection or calling the authenticated storage capability.
  const ssrf = await start({ ...options, download: createHttpsUrlDownloader({ lookup: async () => [{ address: '8.8.8.8', family: 4 }, { address: '169.254.169.254', family: 4 }], request: () => assert.fail('SSRF must not connect') }) });
  try {
    assert.equal((await request(ssrf.server, valid)).body.code, 'import_url_blocked');
    assert.equal(imports, 1);
  } finally { await ssrf.close(); }

  let entered;
  const entering = new Promise(resolve => { entered = resolve; });
  let rolledBack = false;
  const blocked = await start({ ...options, config: { enabled: true, maxConcurrentRequests: 1 }, download: async (_url, { signal }) => {
    entered();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    // A real storage transaction rolls back before rejecting. close() must wait
    // for this work rather than closing the store under the pending import.
    await new Promise(resolve => setTimeout(resolve, 10));
    rolledBack = true;
    throw Object.assign(new Error('Cancelled'), { code: 'URL_CANCELLED' });
  } });
  try {
    const pending = request(blocked.server, valid);
    await entering;
    assert.equal((await request(blocked.server, valid)).status, 429);
    await blocked.routes.close();
    assert(rolledBack);
    assert.equal((await pending).status, 408);
    assert.equal((await request(blocked.server, valid)).status, 404);
  } finally { await blocked.close(); }
  console.log('Render URL import route tests passed');
})().catch(failure => { console.error(failure); process.exitCode = 1; });

'use strict';

const assert = require('assert');
const http = require('http');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createServer, startServer } = require('../src/server');
const { renderUploadConfigFromEnv } = require('../src/render-upload-routes');

const prefix = '/v1/relay/render/uploads';
const origin = 'https://render.example';
const otherOrigin = 'https://other.example';
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function request(server, method, route, body = '', extra = {}, partial = false, agent = false) {
  let req;
  const response = new Promise((resolve, reject) => {
    req = http.request({ hostname: '127.0.0.1', port: server.address().port, method, path: route, agent, headers: {
      Origin: origin, 'X-Alorbach-Bridge-Token': 'paired', 'Content-Length': Buffer.byteLength(body), ...extra,
    } }, res => {
      const parts = [];
      res.on('data', bytes => parts.push(bytes));
      res.on('end', () => { if (process.env.UPLOAD_TEST_TRACE) console.log(method, route, res.statusCode); resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(Buffer.concat(parts).toString() || '{}'), reusedSocket: req.reusedSocket }); if (!agent) req.destroy(); });
      res.on('error', error => { error.route = `${method} ${route}`; reject(error); });
    });
    req.on('error', error => { error.route = `${method} ${route}`; reject(error); });
    if (partial) { req.flushHeaders(); if (body) req.write(body); }
    else req.end(body);
  });
  return { response, get req() { return req; } };
}
async function post(server, value) {
  return request(server, 'POST', prefix, JSON.stringify(value), { 'Content-Type': 'application/json' }).response;
}
async function make(server, bytes, chunkBytes = 3) {
  const result = await post(server, { total_bytes: bytes.length, chunk_bytes: chunkBytes, sha256: sha(bytes) });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return result.body.upload;
}
async function chunk(server, entry, index, bytes, extra = {}) {
  return request(server, 'PUT', `${prefix}/${entry.id}/chunks/${index}`, bytes, { 'Content-Type': 'application/octet-stream', 'X-Upload-SHA256': sha(bytes), ...extra }).response;
}

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'render-upload-routes-'));
  const servers = [];
  let token = 'paired';
  const security = {
    MAX_BODY_BYTES: 12 * 1024 ** 2, isLocalAddress: () => true,
    normalizeOrigin: value => value || '',
    getPairing: value => [origin, otherOrigin].includes(value) ? { token } : null,
    validateBridgeToken: (value, credential) => [origin, otherOrigin].includes(value) && credential === token,
  };
  async function start(renderUploads) {
    const server = createServer({ security, renderUploads, backends: {}, statusCache: {}, backgroundRefresh: false });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    return server;
  }
  async function stop(server) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await server.closeRenderUploads();
    servers.splice(servers.indexOf(server), 1);
  }
  try {
    const envPrefix = 'ALORBACH_RELAY_RENDER_UPLOADS_';
    assert.deepEqual(renderUploadConfigFromEnv({}), { enabled: false });
    assert.deepEqual(renderUploadConfigFromEnv({ [`${envPrefix}ENABLED`]: '0', [`${envPrefix}ROOT`]: '../ignored' }), { enabled: false });
    const environment = { [`${envPrefix}ENABLED`]: '1', [`${envPrefix}ROOT`]: path.join(temporary, 'env'), [`${envPrefix}PRIVATE_ROOT_CONFIRMED`]: '1' };
    assert.equal(renderUploadConfigFromEnv(environment).enabled, true);
    assert.throws(() => renderUploadConfigFromEnv({ ...environment, [`${envPrefix}ENABLED`]: 'true' }));
    assert.throws(() => renderUploadConfigFromEnv({ ...environment, [`${envPrefix}PRIVATE_ROOT_CONFIRMED`]: '0' }));
    assert.throws(() => renderUploadConfigFromEnv({ ...environment, [`${envPrefix}ROOT`]: '../relative' }));
    for (const value of ['0', '-1', '1.5', '1e6', '999999999999999999999', '9']) {
      assert.throws(() => renderUploadConfigFromEnv({ ...environment, [`${envPrefix}MAX_CONCURRENT_REQUESTS`]: value }));
    }
    assert.equal(renderUploadConfigFromEnv({ ...environment, [`${envPrefix}MAX_TOTAL_BYTES`]: '1048576' }).maxTotalBytes, 1048576);
    assert.equal(renderUploadConfigFromEnv({ ...environment, [`${envPrefix}MAX_PRINCIPAL_UPLOADS`]: '9' }).maxPrincipalUploads, 9);
    assert.equal(renderUploadConfigFromEnv({ ...environment, [`${envPrefix}MAX_UPLOADS`]: '20' }).maxUploads, 20);
    const disabled = await start();
    assert.equal((await post(disabled, {})).status, 404);
    await stop(disabled);
    assert.throws(() => createServer({ security, backends: {}, statusCache: {}, backgroundRefresh: false, renderUploads: { enabled: true, root: temporary } }), /privateRootConfirmed/);
    const root = path.join(temporary, 'private');
    const server = await start({ enabled: true, root, privateRootConfirmed: true });
    const bytes = Buffer.from('abcdefg');
    const entry = await make(server, bytes);
    for (let i = 0; i < 8; i++) await make(server, Buffer.from('x'));
    const item = `${prefix}/${entry.id}`;
    assert.equal((await request(server, 'GET', item, '', { 'X-Alorbach-Bridge-Token': 'invalid' }).response).status, 403);
    const unauthorizedSlow = request(server, 'PUT', `${item}/chunks/0`, '', { 'X-Alorbach-Bridge-Token': 'invalid', 'Content-Length': 3, 'Content-Type': 'application/octet-stream', 'X-Upload-SHA256': sha('abc') }, true);
    const unauthorizedReply = await unauthorizedSlow.response;
    assert.equal(unauthorizedReply.status, 403);
    assert.equal(unauthorizedReply.headers.connection, 'close');
    const keepaliveEntry = await make(server, Buffer.from('abc'));
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const keepaliveHeaders = { 'Content-Type': 'application/octet-stream', 'X-Upload-SHA256': sha('abc') };
      const keepalivePath = `${prefix}/${keepaliveEntry.id}/chunks/0`;
      const firstChunk = await request(server, 'PUT', keepalivePath, 'abc', keepaliveHeaders, false, agent).response;
      assert.equal(firstChunk.status, 200);
      assert.notEqual(firstChunk.headers.connection, 'close');
      const retriedChunk = await request(server, 'PUT', keepalivePath, 'abc', keepaliveHeaders, false, agent).response;
      assert.equal(retriedChunk.status, 200);
      assert.equal(retriedChunk.reusedSocket, true, 'Successful chunk retries should reuse the authenticated connection');
    } finally { agent.destroy(); }
    assert.equal((await request(server, 'GET', item, '', { 'X-Alorbach-Bridge-Token': '' }).response).status, 403);
    assert.equal((await request(server, 'GET', `${item}?bridge_token=paired`).response).status, 400);
    assert.equal((await request(server, 'GET', `${item}?x=1`).response).status, 400);
    assert.equal((await request(server, 'GET', item, '', { Origin: otherOrigin }).response).status, 404);
    token = 'new-pairing';
    assert.equal((await request(server, 'GET', item, '', { 'X-Alorbach-Bridge-Token': token }).response).status, 404);
    token = 'paired';
    assert.equal((await request(server, 'GET', `${prefix}/../uploads/${entry.id}`).response).status, 400);
    assert.equal((await request(server, 'PUT', `${item}/chunks/01`).response).status, 400);
    assert.equal((await request(server, 'GET', `${item}/chunks/0`).response).status, 405);
    const options = await request(server, 'OPTIONS', item, '', { 'X-Alorbach-Bridge-Token': '' }).response;
    assert.equal(options.status, 204);
    assert(options.headers['access-control-allow-headers'].includes('X-Upload-SHA256'));
    assert.equal(options.headers['access-control-allow-origin'], origin);
    assert.equal(options.headers['access-control-allow-private-network'], 'true');
    assert.equal((await request(server, 'OPTIONS', item, '', { Origin: 'https://unpaired.example' }).response).status, 403);
    assert.equal((await request(server, 'POST', `${item}/complete`).response).status, 409);
    assert.equal((await chunk(server, entry, 1, bytes.subarray(3, 6))).status, 409);
    assert.equal((await chunk(server, entry, 0, bytes.subarray(0, 3), { 'X-Upload-SHA256': sha('xyz') })).status, 400);
    const parallel = await Promise.all([chunk(server, entry, 0, bytes.subarray(0, 3)), chunk(server, entry, 0, bytes.subarray(0, 3))]);
    assert(parallel.every(result => result.status === 200));
    assert.equal((await chunk(server, entry, 0, Buffer.from('xyz'))).status, 409);
    assert.equal((await chunk(server, entry, 1, bytes.subarray(3, 6))).status, 200);
    assert.equal((await chunk(server, entry, 2, bytes.subarray(6))).status, 200);
    const complete = await request(server, 'POST', `${item}/complete`).response;
    assert.equal(complete.status, 200);
    assert.equal(complete.body.upload.complete, true);
    assert(!JSON.stringify(complete.body).includes(root));
    assert(!JSON.stringify(complete.body).includes('principal'));
    await stop(server);
    const reopened = await start({ enabled: true, root, privateRootConfirmed: true });
    assert.equal((await request(reopened, 'GET', item).response).body.upload.complete, true);
    assert.equal((await request(reopened, 'DELETE', item).response).status, 200);
    assert.equal((await request(reopened, 'GET', item).response).status, 404);
    // This binary body exceeds the old JSON reader limit and must arrive intact.
    const large = Buffer.alloc(13 * 1024 ** 2, 0xa5);
    const largeEntry = await make(reopened, large, 32 * 1024 ** 2);
    assert.equal((await chunk(reopened, largeEntry, 0, large)).status, 200);
    assert.equal((await request(reopened, 'POST', `${prefix}/${largeEntry.id}/complete`).response).status, 200);
    const tooLarge = request(reopened, 'PUT', `${prefix}/${largeEntry.id}/chunks/0`, '', { 'Content-Type': 'application/octet-stream', 'Content-Length': 32 * 1024 ** 2 + 1, 'X-Upload-SHA256': sha('x') }, true);
    assert.equal((await tooLarge.response).status, 400);
    assert.equal((await post(reopened, { total_bytes: 1, sha256: sha('x'), path: '../file' })).status, 400);
    await stop(reopened);

    const limited = await start({ enabled: true, privateRootConfirmed: true, root: path.join(temporary, 'limits'), maxFileBytes: 10, maxTotalBytes: 10, maxPrincipalBytes: 10, maxUploads: 1, ttlMs: 60000 });
    const reserved = await make(limited, Buffer.from('abc'));
    assert.equal((await post(limited, { total_bytes: 1, sha256: sha('x') })).status, 429);
    const realNow = Date.now;
    const future = realNow() + 60001;
    Date.now = () => future;
    try {
      assert.equal((await request(limited, 'GET', `${prefix}/${reserved.id}`).response).status, 410);
      await make(limited, Buffer.from('x'));
      assert(!(await fs.readdir(path.join(temporary, 'limits'))).includes(reserved.id));
    } finally { Date.now = realNow; }
    await stop(limited);

    const slow = await start({ enabled: true, privateRootConfirmed: true, root: path.join(temporary, 'slow'), maxConcurrentRequests: 1, uploadTimeoutMs: 150 });
    const slowEntry = await make(slow, Buffer.from('abc'));
    const partial = request(slow, 'PUT', `${prefix}/${slowEntry.id}/chunks/0`, 'a', { 'Content-Type': 'application/octet-stream', 'Content-Length': 3, 'X-Upload-SHA256': sha('abc') }, true);
    const partialFailure = assert.rejects(partial.response, error => ['ECONNRESET', 'ECONNABORTED'].includes(error.code));
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal((await request(slow, 'GET', `${prefix}/${slowEntry.id}`).response).status, 429);
    await partialFailure;
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal((await request(slow, 'GET', `${prefix}/${slowEntry.id}`).response).body.upload.nextChunk, 0);
    const aborted = request(slow, 'PUT', `${prefix}/${slowEntry.id}/chunks/0`, 'a', { 'Content-Type': 'application/octet-stream', 'Content-Length': 3, 'X-Upload-SHA256': sha('abc') }, true);
    const abortedFailure = assert.rejects(aborted.response);
    await new Promise(resolve => setTimeout(resolve, 20));
    aborted.req.destroy();
    await abortedFailure;
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal((await chunk(slow, slowEntry, 0, Buffer.from('abc'))).status, 200);
    await stop(slow);

    const invalidRoot = path.join(temporary, 'regular-file');
    await fs.writeFile(invalidRoot, 'not a directory', { mode: 0o600 });
    const unavailable = await start({ enabled: true, privateRootConfirmed: true, root: invalidRoot });
    const failure = await post(unavailable, { total_bytes: 1, sha256: sha('x') });
    assert.equal(failure.status, 503);
    assert(!JSON.stringify(failure.body).includes(invalidRoot));
    await stop(unavailable);

    // The normal serve/packaged entry point calls startServer; inherited operator
    // environment settings must reach the controller without an options object.
    const probe = http.createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const availablePort = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const saved = new Map(Object.keys(environment).map(key => [key, process.env[key]]));
    try {
      Object.assign(process.env, environment);
      const started = await startServer({ port: availablePort, security, backends: {}, statusCache: {}, backgroundRefresh: false });
      servers.push(started.server);
      await make(started.server, Buffer.from('abc'));
      assert((await fs.readdir(environment[`${envPrefix}ROOT`])).some(name => /^[0-9a-f-]{36}$/.test(name)));
      await stop(started.server);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    console.log('render upload route tests passed');
  } finally {
    for (const server of [...servers]) await stop(server);
    await fs.rm(temporary, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

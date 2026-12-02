'use strict';

const assert = require('assert');
const http = require('http');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createRenderUploadRoutes } = require('../src/render-upload-routes');

const origin = 'https://render.example';
const otherOrigin = 'https://other.example';
const prefix = '/v1/relay/render/uploads';
const sha = value => crypto.createHash('sha256').update(value).digest('hex');

(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'render-upload-blender-bridge-'));
  let currentToken = 'paired-secret';
  const security = {
    normalizeOrigin(value) { try { return new URL(value).origin; } catch { return ''; } },
    validateBridgeToken: (value, token) => [origin, otherOrigin].includes(value) && token === currentToken,
  };
  const requirePairing = (req, res) => {
    if (security.validateBridgeToken(req.headers.origin, req.headers['x-alorbach-bridge-token'])) return req.headers.origin;
    res.writeHead(403); res.end('{}'); return null;
  };
  const routes = createRenderUploadRoutes({ config: { enabled: true, root, privateRootConfirmed: true, ttlMs: 60000 }, security, requirePairing });
  const server = http.createServer((req, res) => routes.handle(req, res, new URL(req.url, 'http://localhost')).catch(error => { res.destroy(error); }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const request = (method, target, body = Buffer.alloc(0), headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, method, path: target,
      headers: { Origin: origin, 'X-Alorbach-Bridge-Token': currentToken, 'Content-Length': body.length, ...headers } }, res => {
      const parts = []; res.on('data', bytes => parts.push(bytes));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(parts).toString() || '{}') }));
      res.on('error', reject);
    });
    req.on('error', reject); req.end(body);
  });
  async function make(bytes, complete = true) {
    const created = await request('POST', prefix, Buffer.from(JSON.stringify({ total_bytes: bytes.length, chunk_bytes: bytes.length, sha256: sha(bytes) })), { 'Content-Type': 'application/json' });
    assert.equal(created.status, 201);
    const id = created.body.upload.id;
    assert.equal((await request('PUT', `${prefix}/${id}/chunks/0`, bytes, { 'Content-Type': 'application/octet-stream', 'X-Upload-SHA256': sha(bytes) })).status, 200);
    if (complete) assert.equal((await request('POST', `${prefix}/${id}/complete`)).status, 200);
    return id;
  }
  const pin = (id, overrides = {}) => routes.blenderUploads.pin({ id, origin, token: currentToken, ...overrides });
  const realNow = Date.now;
  try {
    const bytes = Buffer.from('finalized blender script\n');
    const incomplete = await make(bytes, false);
    await assert.rejects(pin(incomplete), { code: 'UPLOAD_INCOMPLETE' });
    const id = await make(bytes);
    for (const overrides of [{ token: '' }, { token: 'wrong' }, { token: ' paired-secret' }, { origin: `${origin}/` }, { origin: otherOrigin }]) {
      await assert.rejects(pin(id, overrides), { code: 'NOT_FOUND' });
    }
    currentToken = 'replacement-secret';
    await assert.rejects(pin(id), { code: 'NOT_FOUND' });
    currentToken = 'paired-secret';
    const lease = await pin(id);
    assert.deepEqual(Object.keys(lease).sort(), ['open', 'release', 'sha256', 'sizeBytes']);
    assert.equal(lease.sha256, sha(bytes));
    assert.equal(lease.sizeBytes, bytes.length);
    assert.equal((await request('DELETE', `${prefix}/${id}`)).status, 409, 'queued pin blocks deletion');
    // A new scheduler lease fails after TTL; an already admitted job still reads.
    Date.now = () => realNow() + 120000;
    await assert.rejects(pin(id), { code: 'UPLOAD_EXPIRED' });
    await make(bytes); // create runs TTL cleanup; the admitted pin must survive it.
    const stream = await lease.open();
    const parts = []; for await (const part of stream) parts.push(part);
    assert.deepEqual(Buffer.concat(parts), bytes);
    Date.now = realNow;
    await Promise.all([lease.release(), lease.release()]);
    await assert.rejects(lease.open(), { code: 'INVALID_CAPABILITY' });
    assert.equal((await request('DELETE', `${prefix}/${id}`)).status, 200);

    const streamingId = await make(Buffer.alloc(128 * 1024, 65));
    const streamingLease = await pin(streamingId);
    const unread = await streamingLease.open();
    await assert.rejects(streamingLease.open(), { code: 'UPLOAD_BUSY' });
    await streamingLease.release();
    assert(unread.closed, 'release closes unconsumed readers before unpinning');
    assert.equal((await request('DELETE', `${prefix}/${streamingId}`)).status, 200);

    const racingId = await make(bytes);
    const racingLease = await pin(racingId);
    const opening = racingLease.open();
    const releasing = racingLease.release();
    await assert.rejects(opening, { code: 'INVALID_CAPABILITY' });
    await releasing;
    assert.equal((await request('DELETE', `${prefix}/${racingId}`)).status, 200);

    const queuedId = await make(bytes);
    const queuedLease = await pin(queuedId);
    await queuedLease.release(); // A queued cancellation never opens a stream.
    assert.equal((await request('DELETE', `${prefix}/${queuedId}`)).status, 200);

    const disabled = createRenderUploadRoutes({ security, requirePairing });
    assert.equal(disabled.blenderUploads, null, 'disabled uploads must not advertise a pin capability to render jobs');
    await disabled.close();
    const shutdownId = await make(bytes);
    const shutdownLease = await pin(shutdownId);
    const shutdownReader = await shutdownLease.open();
    await routes.close();
    assert(shutdownReader.closed);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, shutdownId, 'leases.json'), 'utf8')).pins, []);
    await assert.rejects(pin(queuedId), { code: 'STORE_CLOSED' });
    await assert.rejects(fs.stat(path.join(root, '.owner-lock')), { code: 'ENOENT' });
    console.log('render-upload-blender-bridge tests passed');
  } finally {
    Date.now = realNow;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await routes.close();
    await fs.rm(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs').promises;
const http = require('http');
const os = require('os');
const path = require('path');
const { createServer } = require('../src/server');
const { RenderUploadStore } = require('../src/render-upload-store');
const { MULTIPART_CHUNK_BYTES } = require('../src/multipart-render-upload');

const origin = 'https://rollback.example';
const route = '/v1/relay/render/uploads/multipart';
const boundary = '----RollbackFaultBoundary';
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check) {
  for (let i = 0; i < 300; i++) { if (await check()) return; await delay(5); }
  assert.fail('Controller fault condition did not become true');
}
function form(bytes, wrongHash = false) {
  const prefix = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n${JSON.stringify({ total_bytes: bytes.length, sha256: wrongHash ? '0'.repeat(64) : sha(bytes) })}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="blob"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  return { prefix, body: Buffer.concat([prefix, bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]) };
}
function request(server, body, partial) {
  let client;
  const response = new Promise((resolve, reject) => {
    client = http.request({ host: '127.0.0.1', port: server.address().port, path: route, method: 'POST', headers: {
      Origin: origin, 'X-Alorbach-Bridge-Token': 'paired', 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length,
    } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    client.on('error', reject);
    if (partial === undefined) client.end(body);
    else client.write(body.subarray(0, partial));
  });
  response.catch(() => {});
  return { client, response };
}

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'multipart-rollback-failure-'));
  const originalFinish = RenderUploadStore.prototype.finishImport;
  let faultRoot;
  let captured;
  RenderUploadStore.prototype.finishImport = function (owner, options = {}) {
    if (options.rollback && this.root === faultRoot) {
      captured = { store: this, owner };
      return Promise.reject(Object.assign(new Error('Private storage fault should never reach HTTP'), { code: 'EACCES' }));
    }
    return originalFinish.call(this, owner, options);
  };
  const servers = [];
  try {
    for (const mode of ['clean_abort', 'active_fault', 'settled_fault']) {
      const root = path.join(temporary, mode);
      captured = undefined;
      faultRoot = mode === 'clean_abort' ? undefined : root;
      const security = {
        MAX_BODY_BYTES: 12 * 1024 ** 2, isLocalAddress: () => true,
        normalizeOrigin: value => value === origin ? origin : '',
        getPairing: value => value === origin ? {} : null,
        validateBridgeToken: (value, token) => value === origin && token === 'paired',
      };
      const server = createServer({ security, backends: {}, statusCache: {}, backgroundRefresh: false,
        renderUploads: { enabled: true, privateRootConfirmed: true, root } });
      servers.push(server);
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const bytes = Buffer.alloc(MULTIPART_CHUNK_BYTES + 128, 0x6a);
      const upload = form(bytes, mode === 'settled_fault');
      const pending = request(server, upload.body, mode === 'settled_fault' ? undefined : upload.prefix.length + MULTIPART_CHUNK_BYTES + 1);
      try {
        if (mode === 'settled_fault') {
          const failure = await pending.response;
          assert.equal(failure.status, 503);
          assert.equal(failure.body.code, 'upload_storage_unavailable');
          assert(!JSON.stringify(failure.body).includes('Private storage fault'));
          assert(!JSON.stringify(failure.body).includes(root));
          assert.equal((await request(server, form(Buffer.from('next')).body).response).status, 503, 'Rollback failure must prevent further multipart ingestion');
        } else {
          await waitFor(async () => {
            try {
              const ids = (await fs.readdir(root)).filter(name => /^[0-9a-f-]{36}$/.test(name));
              return ids.length && (await fs.readdir(path.join(root, ids[0]))).some(name => name.endsWith('.chunk'));
            } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
          });
        }
        if (mode === 'clean_abort') {
          await server.prepareShutdown();
          await assert.rejects(pending.response);
          await assert.rejects(fs.access(path.join(root, '.owner-lock')), error => error.code === 'ENOENT');
        } else {
          await assert.rejects(server.prepareShutdown(), error => error.code === 'IMPORT_ROLLBACK_FAILED');
          if (mode === 'active_fault') await assert.rejects(pending.response);
          assert(captured, 'The real controller must attempt rollback');
          await fs.access(path.join(root, '.owner-lock'));
          assert(captured.store.entries.get(captured.owner.id).importing, 'Failed rollback retains its active hold');
          assert.equal(captured.store.storageBudget.total(), bytes.length, 'Bytes on disk remain fully charged');
          await assert.rejects(server.closeRenderUploads(), error => error.code === 'IMPORT_ROLLBACK_FAILED', 'Failure must remain sticky after the request leaves the active set');
        }
      } finally {
        pending.client.destroy();
        faultRoot = undefined;
        if (captured) {
          await originalFinish.call(captured.store, captured.owner, { rollback: true });
          await captured.store.close();
          captured = undefined;
        }
        server.closeAllConnections();
        if (server.listening) await new Promise(resolve => server.close(resolve));
      }
    }
    console.log('Multipart controller rollback failure tests passed');
  } finally {
    faultRoot = undefined;
    RenderUploadStore.prototype.finishImport = originalFinish;
    for (const server of servers) {
      server.closeAllConnections();
      if (server.listening) await new Promise(resolve => server.close(resolve));
    }
    await fs.rm(temporary, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

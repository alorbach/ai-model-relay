'use strict';

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { RenderUploadStore } = require('../src/render-upload-store');
const { receiveMultipartUpload, parseMultipartRequest, MULTIPART_CHUNK_BYTES } = require('../src/multipart-render-upload');

const owner = { principal: 'pairing:server-derived', origin: 'https://render.example' };
const boundary = '----RelayMultipartTest';
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function envelope(bytes, options = {}) {
  const metadata = options.metadata ?? { total_bytes: bytes.length, sha256: hash(bytes) };
  const prefix = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\n${options.fileHeaders ?? 'Content-Disposition: form-data; name="file"; filename="blob"\r\nContent-Type: application/octet-stream'}\r\n\r\n`);
  return Buffer.concat([prefix, bytes, Buffer.from(options.suffix ?? `\r\n--${boundary}--\r\n`)]);
}
function request(body, options = {}) {
  const fragment = options.fragment ?? 137;
  const stream = Readable.from((async function* () {
    for (let offset = 0; offset < body.length; offset += fragment) yield body.subarray(offset, offset + fragment);
  })(), { objectMode: false, highWaterMark: 16 * 1024 });
  stream.headers = { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': String(body.length), ...options.headers };
  return stream;
}
async function collect(stream) {
  const parts = [];
  for await (const bytes of stream) parts.push(bytes);
  return Buffer.concat(parts);
}

(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multipart-render-upload-'));
  const store = await RenderUploadStore.open({ root, maxFileBytes: 32 * 1024 ** 2, maxTotalBytes: 64 * 1024 ** 2 });
  try {
    const binary = Buffer.concat([crypto.randomBytes(2 * MULTIPART_CHUNK_BYTES + 517), Buffer.from(`\r\n--${boundary}\r\nembedded binary marker`)]);
    const input = request(envelope(binary));
    const completed = await receiveMultipartUpload({ req: input, store, owner });
    assert.equal(completed.complete, true);
    assert.equal(completed.chunkBytes, MULTIPART_CHUNK_BYTES);
    assert.equal(completed.nextChunk, 3);
    assert.deepEqual(await collect(await store.openReadStream({ ...owner, id: completed.id })), binary);
    await assert.rejects(store.status({ ...owner, principal: 'different', id: completed.id }), error => error.code === 'NOT_FOUND');
    await store.remove({ ...owner, id: completed.id });

    const tiny = Buffer.from('binary\u0000data');
    const noFinalCrlf = envelope(tiny, { suffix: `\r\n--${boundary}--` });
    const tinyUpload = await receiveMultipartUpload({ req: request(noFinalCrlf, { fragment: 1 }), store, owner });
    await store.remove({ ...owner, id: tinyUpload.id });

    const cases = [
      { metadata: { total_bytes: tiny.length, sha256: '0'.repeat(64) }, code: 'UPLOAD_HASH' },
      { metadata: { total_bytes: tiny.length - 1, sha256: hash(tiny) } },
      { metadata: { total_bytes: tiny.length + 1, sha256: hash(tiny) } },
      { metadata: { total_bytes: tiny.length, sha256: hash(tiny), path: '../escape' } },
      { metadata: { total_bytes: tiny.length, sha256: hash(tiny), extra: 'x'.repeat(4096) } },
      { metadata: { total_bytes: 33 * 1024 ** 2, sha256: hash(tiny) }, declaredLength: 33 * 1024 ** 2 + 500 },
      { fileHeaders: 'Content-Disposition: form-data; name="file"\r\nContent-Type: application/octet-stream\r\nContent-Type: application/octet-stream' },
      { fileHeaders: 'Content-Disposition: form-data; name="file"; filename*=UTF-8\'\'example\r\nContent-Type: application/octet-stream' },
      { fileHeaders: 'Content-Disposition: form-data; name="other"\r\nContent-Type: application/octet-stream' },
      { fileHeaders: 'Content-Disposition: form-data; name="file"\r\nContent-Type: text/plain' },
      { fileHeaders: `Content-Disposition: form-data; name="file"\r\nX-Extra: ${'x'.repeat(4096)}` },
      { suffix: `\r\n--${boundary}\r\nContent-Disposition: form-data; name="extra"\r\n\r\nvalue\r\n--${boundary}--` },
      { suffix: `\r\n--${boundary}--\r\nepilogue` },
      { suffix: '\r\n--wrong--\r\n' },
    ];
    for (const test of cases) {
      const body = envelope(tiny, test);
      const req = request(body, test.declaredLength ? { headers: { 'content-length': String(test.declaredLength) } } : {});
      await assert.rejects(receiveMultipartUpload({ req, store, owner }), error => error.code === (test.code || 'INVALID_ARGUMENT'));
      req.destroy();
      assert.equal(store.entries.size, 0, 'Every rejected multipart must release its reservation');
    }
    for (const headers of [
      { 'content-type': 'multipart/form-data' },
      { 'content-type': `multipart/form-data; boundary=${'x'.repeat(71)}` },
      { 'content-length': '1e3' }, { 'content-length': '0' },
      { 'content-length': undefined }, { 'transfer-encoding': 'chunked' },
    ]) assert.throws(() => parseMultipartRequest(request(envelope(tiny), { headers })), error => error.code === 'INVALID_ARGUMENT');

    // Errors during metadata ingestion keep their transport/abort identity;
    // only malformed JSON is normalized to INVALID_ARGUMENT.
    const metadataHeader = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n`);
    const transportError = Object.assign(new Error('metadata connection reset'), { code: 'ECONNRESET' });
    for (const abortDuringMetadata of [false, true]) {
      const abort = new AbortController();
      let reads = 0;
      const req = {
        headers: request(envelope(tiny)).headers,
        iterator() {
          return {
            async next() {
              if (reads++ === 0) return { done: false, value: metadataHeader };
              if (!abortDuringMetadata) throw transportError;
              abort.abort();
              return { done: false, value: Buffer.from('{"total_bytes":') };
            },
            async return() { return { done: true }; },
          };
        },
      };
      await assert.rejects(receiveMultipartUpload({ req, store, owner, signal: abort.signal }),
        error => abortDuringMetadata ? error.code === 'UPLOAD_ABORTED' : error === transportError);
      assert.equal(store.entries.size, 0);
    }
    const malformedJson = Buffer.from(envelope(tiny).toString().replace('{"total_bytes"', '{"total_bytes"?'));
    await assert.rejects(receiveMultipartUpload({ req: request(malformedJson), store, owner }), error => error.code === 'INVALID_ARGUMENT');

    // A failed transport still removes already committed chunks and metadata.
    const controller = new AbortController();
    const originalPut = store.putChunk.bind(store);
    store.putChunk = async value => {
      const result = await originalPut(value);
      controller.abort();
      return result;
    };
    await assert.rejects(receiveMultipartUpload({ req: request(envelope(binary)), store, owner, signal: controller.signal }), error => error.code === 'UPLOAD_ABORTED');
    assert.equal(store.entries.size, 0);
    store.putChunk = originalPut;

    // Transport errors must not let iterator.return() bypass cleanup.
    const failed = request(envelope(binary));
    store.putChunk = async value => {
      const result = await originalPut(value);
      failed.destroy(new Error('simulated disconnect'));
      return result;
    };
    await assert.rejects(receiveMultipartUpload({ req: failed, store, owner }));
    assert.equal(store.entries.size, 0);
    store.putChunk = originalPut;

    // Awaiting the store prevents the request cursor from reading subsequent
    // megabytes while a disk write is blocked; stream HWM is the only read-ahead.
    let release;
    let entered;
    const blocked = new Promise(resolve => { release = resolve; });
    const writing = new Promise(resolve => { entered = resolve; });
    let producedBytes = 0;
    const body = envelope(binary);
    const slowInput = Readable.from((async function* () {
      for (let offset = 0; offset < body.length; offset += 4096) {
        const bytes = body.subarray(offset, offset + 4096);
        producedBytes += bytes.length;
        yield bytes;
      }
    })(), { objectMode: false, highWaterMark: 16384 });
    slowInput.headers = request(body).headers;
    let maximumChunk = 0;
    store.putChunk = async value => {
      maximumChunk = Math.max(maximumChunk, value.size);
      if (value.index === 0) { entered(); await blocked; }
      return originalPut(value);
    };
    const result = receiveMultipartUpload({ req: slowInput, store, owner });
    await writing;
    assert(producedBytes <= MULTIPART_CHUNK_BYTES + 65536, `Unexpected read ahead: ${producedBytes}`);
    release();
    const backed = await result;
    assert.equal(maximumChunk, MULTIPART_CHUNK_BYTES);
    await store.remove({ ...owner, id: backed.id });
    store.putChunk = originalPut;

    // Quotas are checked for a multi-GB declaration before consuming file data.
    const largeDeclaredBytes = 5 * 1024 ** 3;
    const declaredBody = envelope(binary, { metadata: { total_bytes: largeDeclaredBytes, sha256: hash(binary) } });
    let producedBeforeReservation = 0;
    const deniedInput = Readable.from((async function* () {
      for (let offset = 0; offset < declaredBody.length; offset += 4096) {
        const bytes = declaredBody.subarray(offset, offset + 4096);
        producedBeforeReservation += bytes.length;
        yield bytes;
      }
    })(), { objectMode: false, highWaterMark: 16384 });
    deniedInput.headers = { ...request(declaredBody).headers, 'content-length': String(largeDeclaredBytes + declaredBody.length - binary.length) };
    const deniedStore = {
      cleanup: async () => {},
      createImport: async value => {
        assert.equal(value.totalBytes, largeDeclaredBytes);
        assert(producedBeforeReservation <= 32768);
        throw Object.assign(new Error('quota'), { code: 'LIMIT_EXCEEDED' });
      },
      putChunk: () => { throw new Error('Must reserve before accepting a file'); },
    };
    await assert.rejects(receiveMultipartUpload({ req: deniedInput, store: deniedStore, owner }), error => error.code === 'LIMIT_EXCEEDED');
    deniedInput.destroy();

    // Exercise IncomingMessage on an actual socket, after a chunk has already
    // committed. A disconnect must remove that chunk and its full reservation.
    let committed;
    const firstCommitted = new Promise(resolve => { committed = resolve; });
    let handled;
    const disconnected = new Promise(resolve => { handled = resolve; });
    store.putChunk = async value => {
      const result = await originalPut(value);
      committed();
      return result;
    };
    const server = http.createServer(async (req, res) => {
      const abort = new AbortController();
      req.once('aborted', () => abort.abort());
      try {
        await receiveMultipartUpload({ req, store, owner, signal: abort.signal });
        res.end('unexpected success');
        handled(new Error('Disconnected upload unexpectedly succeeded'));
      } catch (error) { handled(error); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const wireBody = envelope(binary);
      const client = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', headers: request(wireBody).headers });
      client.on('error', () => {});
      client.write(wireBody.subarray(0, MULTIPART_CHUNK_BYTES + 8192));
      let timeout;
      try {
        await Promise.race([firstCommitted, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('First HTTP chunk did not commit')), 5000); })]);
      } finally { clearTimeout(timeout); client.destroy(); }
      await disconnected;
      assert.equal(store.entries.size, 0);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      store.putChunk = originalPut;
    }
    console.log('multipart render upload tests passed');
  } finally {
    await store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

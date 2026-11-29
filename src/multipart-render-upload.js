'use strict';

// A deliberately small multipart profile: metadata first, one binary file last.
// The authenticated route owns admission, origin checks and transport deadlines.
const crypto = require('crypto');
const { Readable } = require('stream');

const MULTIPART_CHUNK_BYTES = 1024 * 1024;
const MAX_METADATA_BYTES = 4096;
const MAX_PART_HEADER_BYTES = 4096;
const MAX_ENVELOPE_BYTES = 16384;
const SHA256 = /^[0-9a-f]{64}$/;

function invalid() {
  throw Object.assign(new Error('Invalid multipart upload'), { code: 'INVALID_ARGUMENT' });
}
function checkSignal(signal) {
  if (signal?.aborted) throw Object.assign(new Error('Multipart upload disconnected'), { code: 'UPLOAD_ABORTED' });
}

// No flowing-mode listeners or unbounded delimiter buffers. A cursor retains
// only the current transport chunk; each next() is driven by the consumer.
class Cursor {
  constructor(stream, signal) {
    this.iterator = stream.iterator({ destroyOnReturn: false });
    this.signal = signal;
    this.bytes = Buffer.alloc(0);
    this.offset = 0;
    this.readBytes = 0;
    this.ended = false;
  }
  async available() {
    checkSignal(this.signal);
    while (this.offset === this.bytes.length && !this.ended) {
      const next = await this.iterator.next();
      checkSignal(this.signal);
      this.ended = next.done;
      this.bytes = next.done ? Buffer.alloc(0) : next.value;
      this.offset = 0;
      if (!Buffer.isBuffer(this.bytes)) invalid();
    }
    return this.bytes.length - this.offset;
  }
  async exact(size) {
    const result = Buffer.allocUnsafe(size);
    let written = 0;
    while (written < size) {
      const available = await this.available();
      if (!available) invalid();
      const take = Math.min(size - written, available);
      this.bytes.copy(result, written, this.offset, this.offset + take);
      this.offset += take;
      this.readBytes += take;
      written += take;
    }
    return result;
  }
  async expect(value) {
    if (!(await this.exact(value.length)).equals(value)) invalid();
  }
  async until(delimiter, maximum) {
    // At most metadata/header bound plus delimiter, even with one-byte packets.
    const result = Buffer.allocUnsafe(maximum + delimiter.length);
    let length = 0;
    while (length < result.length) {
      if (!await this.available()) invalid();
      result[length++] = this.bytes[this.offset++];
      this.readBytes++;
      if (length >= delimiter.length && result.subarray(length - delimiter.length, length).equals(delimiter)) {
        return result.subarray(0, length - delimiter.length);
      }
    }
    invalid();
  }
  async finish() {
    if (await this.available()) invalid();
  }
  async close() { await this.iterator.return(); }
}

function parseMultipartRequest(req) {
  // Restrict boundary grammar to the safe subset emitted by browser FormData.
  const contentType = req.headers['content-type'];
  const match = typeof contentType === 'string' && /^multipart\/form-data;\s*boundary=(?:([A-Za-z0-9'()+_,./:=?-]{1,70})|"([A-Za-z0-9'()+_,./:=?-]{1,70})")$/i.exec(contentType);
  if (!match || req.headers['transfer-encoding'] || !/^[1-9][0-9]*$/.test(req.headers['content-length'] || '')) invalid();
  const contentLength = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(contentLength)) invalid();
  return { boundary: match[1] || match[2], contentLength };
}

function partHeaders(bytes, name) {
  // Reject folded/duplicate/unknown headers and encoded filename extensions.
  // Filename is a disposable form label and is never passed to the store.
  if (bytes.some(value => value < 32 && value !== 13 && value !== 10 || value > 126)) invalid();
  const headers = {};
  for (const line of bytes.toString('ascii').split('\r\n')) {
    const match = /^(Content-Disposition|Content-Type):[ \t]*(.+)$/i.exec(line);
    if (!match) invalid();
    const key = match[1].toLowerCase();
    if (headers[key]) invalid();
    headers[key] = match[2];
  }
  const disposition = name === 'metadata'
    ? /^form-data;\s*name="metadata"$/i
    : /^form-data;\s*name="file"(?:;\s*filename="[^"\\\r\n]{0,255}")?$/i;
  if (!disposition.test(headers['content-disposition'] || '')) invalid();
  if (name === 'metadata') {
    if (headers['content-type'] && headers['content-type'].toLowerCase() !== 'application/json') invalid();
  } else if (headers['content-type']?.toLowerCase() !== 'application/octet-stream') invalid();
}

/**
 * Caller MUST authenticate owner from header-only pairing, enforce canonical
 * route/origin, bounded concurrent requests and a timeout that aborts req.
 * The shared store reserves declared payload bytes before any file is read.
 */
async function receiveMultipartUpload({ req, store, owner, signal }) {
  const { boundary, contentLength } = parseMultipartRequest(req);
  const cursor = new Cursor(req, signal);
  let entry;
  let success = false;
  try {
    const separator = Buffer.from(`\r\n--${boundary}\r\n`);
    await cursor.expect(Buffer.from(`--${boundary}\r\n`));
    partHeaders(await cursor.until(Buffer.from('\r\n\r\n'), MAX_PART_HEADER_BYTES), 'metadata');
    const metadataBytes = await cursor.until(separator, MAX_METADATA_BYTES);
    let metadata;
    try { metadata = JSON.parse(metadataBytes.toString('utf8')); } catch { invalid(); }
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) ||
        Object.keys(metadata).some(key => !['total_bytes', 'sha256'].includes(key)) ||
        !Number.isSafeInteger(metadata.total_bytes) || metadata.total_bytes < 1 || typeof metadata.sha256 !== 'string' || !SHA256.test(metadata.sha256) ||
        contentLength < metadata.total_bytes || contentLength - metadata.total_bytes > MAX_ENVELOPE_BYTES) invalid();
    checkSignal(signal);
    await store.cleanup();
    checkSignal(signal);
    entry = await store.createImport({ ...owner, totalBytes: metadata.total_bytes, chunkBytes: MULTIPART_CHUNK_BYTES, sha256: metadata.sha256 });
    checkSignal(signal);
    partHeaders(await cursor.until(Buffer.from('\r\n\r\n'), MAX_PART_HEADER_BYTES), 'file');
    for (let offset = 0, index = 0; offset < metadata.total_bytes; index++) {
      const bytes = await cursor.exact(Math.min(MULTIPART_CHUNK_BYTES, metadata.total_bytes - offset));
      checkSignal(signal);
      await store.putChunk({ ...owner, id: entry.id, index, size: bytes.length,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'), stream: Readable.from([bytes]) });
      offset += bytes.length;
    }
    await cursor.expect(Buffer.from(`\r\n--${boundary}--`));
    // Browser FormData implementations differ on a final CRLF. Both exact
    // variants are accepted; extra fields, a preamble and epilogue are rejected.
    if (await cursor.available()) await cursor.expect(Buffer.from('\r\n'));
    await cursor.finish();
    if (cursor.readBytes !== contentLength) invalid();
    checkSignal(signal);
    await store.finalize({ ...owner, id: entry.id });
    checkSignal(signal);
    const result = await store.finishImport({ ...owner, id: entry.id }, { validate: () => checkSignal(signal) });
    success = true;
    return result;
  } finally {
    try { await cursor.close(); }
    finally {
      if (entry && !success) {
        try { await store.finishImport({ ...owner, id: entry.id }, { rollback: true }); }
        catch (error) {
          // An expected disconnect and failed deletion are different outcomes.
          // Preserve the failed import hold/quota and make shutdown fail closed.
          throw Object.assign(new Error('Upload rollback failed', { cause: error }), { code: 'IMPORT_ROLLBACK_FAILED' });
        }
      }
    }
  }
}

module.exports = { receiveMultipartUpload, parseMultipartRequest, MULTIPART_CHUNK_BYTES };

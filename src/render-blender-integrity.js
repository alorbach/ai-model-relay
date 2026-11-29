'use strict';

// Restricted parser for this service's ZIP_STORED/ZIP64 stream, never a general
// archive extractor. Names, order, counts, sizes, CRCs and PNG pixels are checked.
const { Readable, PassThrough } = require('stream');
const { once } = require('events');
const { createInflate } = require('zlib');
const MAX_ARTIFACT_BYTES = 50 * 1024 ** 3;
const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc >>> 0;
});
function crcUpdate(crc, bytes) { for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 255] ^ (crc >>> 8); return crc >>> 0; }
function invalid() { throw Object.assign(new Error('Invalid Blender artifact'), { code: 'BLENDER_ARTIFACT_INVALID' }); }
class Reader {
  constructor(stream, maximum = MAX_ARTIFACT_BYTES) { this.iterator = stream[Symbol.asyncIterator](); this.buffer = Buffer.alloc(0); this.offset = 0; this.ended = false; this.maximum = maximum; }
  async available() {
    while (!this.buffer.length && !this.ended) {
      const next = await this.iterator.next();
      this.ended = !!next.done;
      if (!next.done) this.buffer = Buffer.from(next.value);
    }
    return this.buffer.length;
  }
  async consume(length, onBytes) {
    if (!Number.isSafeInteger(length) || length < 0 || length > this.maximum) invalid();
    while (length) {
      if (!await this.available()) invalid();
      const count = Math.min(length, this.buffer.length, 65536);
      const bytes = this.buffer.subarray(0, count);
      this.buffer = this.buffer.subarray(count); this.offset += count; length -= count;
      if (this.offset > this.maximum) invalid();
      if (onBytes) await onBytes(bytes);
    }
  }
  async read(length, onBytes) {
    if (length > 65536) invalid();
    const parts = [];
    await this.consume(length, async bytes => { parts.push(bytes); if (onBytes) await onBytes(bytes); });
    return Buffer.concat(parts, length);
  }
}
async function png(reader, settings, onBytes) {
  let total = 0, chunks = 0, imageStarted = false, imageClosed = false, ended = false, inflatedBytes = 0, compressedBytes = 0;
  const rowLength = settings.width * 3 + 1;
  const expectedBytes = rowLength * settings.height;
  const inflate = createInflate();
  let inflateFailure;
  const decoded = (async () => {
    for await (const bytes of inflate) {
      if (inflatedBytes + bytes.length > expectedBytes) invalid();
      let rowOffset = (rowLength - inflatedBytes % rowLength) % rowLength;
      for (; rowOffset < bytes.length; rowOffset += rowLength) if (bytes[rowOffset] > 4) invalid();
      inflatedBytes += bytes.length;
    }
  })();
  decoded.catch(error => { inflateFailure = error; inflate.destroy(error); });
  const record = async bytes => { total += bytes.length; if (total > 32 * 1024 ** 2) invalid(); await onBytes(bytes); };
  const read = n => reader.read(n, record);
  try {
    if ((await read(8)).toString('hex') !== '89504e470d0a1a0a') invalid();
    while (!ended) {
      if (++chunks > 8192) invalid();
      const header = await read(8), length = header.readUInt32BE(0), type = header.toString('latin1', 4);
      if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) || length > 32 * 1024 ** 2 || chunks === 1 && type !== 'IHDR') invalid();
      if (['acTL', 'fcTL', 'fdAT'].includes(type)) invalid(); // Static PNG only; no unchecked APNG frames.
      let crc = crcUpdate(0xffffffff, header.subarray(4));
      const body = async bytes => { crc = crcUpdate(crc, bytes); await record(bytes); };
      if (type === 'IHDR') {
        const data = await reader.read(length, body);
        if (chunks !== 1 || length !== 13 || data.readUInt32BE(0) !== settings.width || data.readUInt32BE(4) !== settings.height || data[8] !== 8 || data[9] !== 2 || data[10] || data[11] || data[12]) invalid();
      } else if (type === 'IDAT') {
        if (imageClosed) invalid();
        imageStarted = true;
        await reader.consume(length, async bytes => {
          await body(bytes);
          compressedBytes += bytes.length;
          if (inflateFailure) throw inflateFailure;
          if (!inflate.write(bytes)) await once(inflate, 'drain');
        });
      } else if (type === 'IEND') {
        if (length || !imageStarted) invalid();
        ended = true;
      } else {
        if (imageStarted) imageClosed = true;
        // Ancillary data stays opaque, bounded, CRC-checked; no EXIF/text decode.
        if (type[0] === type[0].toUpperCase() || length > 65536) invalid();
        await reader.consume(length, body);
      }
      if ((await read(4)).readUInt32BE(0) !== ((crc ^ 0xffffffff) >>> 0)) invalid();
    }
    inflate.end(); await decoded;
    if (inflateFailure || inflatedBytes !== expectedBytes || inflate.bytesWritten !== compressedBytes) invalid();
  } finally { inflate.destroy(); await decoded.catch(() => {}); }
}
async function video(reader, settings, verifyVideo, onBytes, zipped) {
  const input = new PassThrough({ highWaterMark: 65536 });
  input.on('error', () => {});
  const checked = Promise.resolve().then(() => verifyVideo(settings, input));
  checked.then(result => {
    if (!result.success) input.destroy(new Error('Video verification failed'));
  }, error => input.destroy(error));
  let size = 0, boxes = 0, mdat = false, moov = false;
  async function forward(bytes) {
    size += bytes.length;
    if (size > reader.maximum) invalid();
    await onBytes(bytes);
    if (input.destroyed) invalid();
    if (!input.write(bytes)) await Promise.race([once(input, 'drain'), checked.then(() => { invalid(); })]);
  }
  try {
    do {
      const header = await reader.read(8);
      let length = header.readUInt32BE(0);
      const type = header.toString('latin1', 4);
      if (++boxes > 1024 || !/^[A-Za-z0-9 ]{4}$/.test(type) || boxes === 1 && type !== 'ftyp') invalid();
      let headerSize = 8;
      if (length === 1) {
        const extended = await reader.read(8), big = extended.readBigUInt64BE(0);
        if (big > BigInt(reader.maximum)) invalid();
        length = Number(big); headerSize = 16;
        await forward(header); await forward(extended);
      } else await forward(header);
      if (length < headerSize || size + length - headerSize > reader.maximum) invalid();
      await reader.consume(length - headerSize, forward);
      if (type === 'moov') moov = true;
      if (type === 'mdat') { if (mdat) invalid(); mdat = true; }
      // Fixed producer faststart MP4 ends with mdat; descriptor follows in ZIP.
      if (zipped && mdat) break;
    } while (await reader.available());
    if (!moov || !mdat) invalid();
    input.end();
    const result = await checked;
    if (!result.success) {
      const error = new Error('Video verification failed');
      error.termination_confirmed = result.termination_confirmed;
      throw error;
    }
  } catch (error) {
    input.destroy(error);
    const result = await checked.catch(() => null);
    if (result?.termination_confirmed === false) error.termination_confirmed = false;
    throw error;
  } finally { input.destroy(); }
}
async function validateArtifact(stream, settings, verifyVideo, limits = {}) {
  const maximum = limits.max_output_bytes ?? MAX_ARTIFACT_BYTES;
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > MAX_ARTIFACT_BYTES) invalid();
  const reader = new Reader(stream, maximum);
  const frameCount = Math.floor((settings.frame_end - settings.frame_start) / settings.frame_step) + 1;
  if (!Number.isSafeInteger(frameCount) || frameCount < 1 || frameCount > 3600) invalid();
  if (settings.output_format === 'mp4') {
    await video(reader, settings, verifyVideo, () => {}, false);
    return;
  }
  const entries = [];
  for (let index = 0; index < frameCount + (settings.output_format === 'both' ? 1 : 0); index++) {
    const offset = reader.offset, header = await reader.read(30);
    const expectedName = index < frameCount ? `frame-${String(index + 1).padStart(6, '0')}.png` : 'animation.mp4';
    if (header.readUInt32LE(0) !== 0x04034b50 || header.readUInt16LE(4) !== 45 || header.readUInt16LE(6) !== 8 || header.readUInt16LE(8) !== 0 || header.readUInt32LE(14) !== 0 || header.readUInt32LE(18) !== 0xffffffff || header.readUInt32LE(22) !== 0xffffffff || header.readUInt16LE(26) !== expectedName.length || header.readUInt16LE(28) !== 20) invalid();
    if ((await reader.read(expectedName.length)).toString('ascii') !== expectedName) invalid();
    const extra = await reader.read(20);
    if (extra.readUInt16LE(0) !== 1 || extra.readUInt16LE(2) !== 16 || extra.subarray(4).some(byte => byte !== 0)) invalid();
    let crc = 0xffffffff, size = 0;
    const record = bytes => { crc = crcUpdate(crc, bytes); size += bytes.length; };
    if (index < frameCount) await png(reader, settings, record);
    else await video(reader, settings, verifyVideo, record, true);
    crc = (crc ^ 0xffffffff) >>> 0;
    const descriptor = await reader.read(24);
    if (descriptor.readUInt32LE(0) !== 0x08074b50 || descriptor.readUInt32LE(4) !== crc || descriptor.readBigUInt64LE(8) !== BigInt(size) || descriptor.readBigUInt64LE(16) !== BigInt(size)) invalid();
    entries.push({ name: expectedName, size, crc, offset });
  }
  const directoryOffset = reader.offset;
  for (const entry of entries) {
    const header = await reader.read(46);
    const size64 = header.readUInt32LE(24) === 0xffffffff;
    const compressed64 = header.readUInt32LE(20) === 0xffffffff;
    const offset64 = header.readUInt32LE(42) === 0xffffffff;
    const extraLength = (Number(size64) + Number(compressed64) + Number(offset64)) * 8;
    if (header.readUInt32LE(0) !== 0x02014b50 || header.readUInt16LE(8) !== 8 || header.readUInt16LE(10) !== 0 || header.readUInt32LE(16) !== entry.crc ||
        !compressed64 && header.readUInt32LE(20) !== entry.size || !size64 && header.readUInt32LE(24) !== entry.size ||
        header.readUInt16LE(28) !== entry.name.length || header.readUInt16LE(30) !== (extraLength ? extraLength + 4 : 0) || header.readUInt16LE(32) || header.readUInt16LE(34) ||
        !offset64 && header.readUInt32LE(42) !== entry.offset) invalid();
    if ((await reader.read(entry.name.length)).toString('ascii') !== entry.name) invalid();
    if (![0, 0x8000].includes((header.readUInt32LE(38) >>> 16) & 0xf000)) invalid();
    if (extraLength) {
      const extra = await reader.read(extraLength + 4);
      if (extra.readUInt16LE(0) !== 1 || extra.readUInt16LE(2) !== extraLength) invalid();
      let position = 4;
      for (const [present, value] of [[size64, entry.size], [compressed64, entry.size], [offset64, entry.offset]]) {
        if (present) { if (extra.readBigUInt64LE(position) !== BigInt(value)) invalid(); position += 8; }
      }
    }
  }
  const directorySize = reader.offset - directoryOffset;
  let signature = await reader.read(4);
  let hasZip64 = false;
  if (signature.readUInt32LE(0) === 0x06064b50) {
    hasZip64 = true;
    const zip64Offset = reader.offset - 4, end64 = await reader.read(52), locator = await reader.read(20);
    if (end64.readBigUInt64LE(0) !== 44n || end64.readUInt32LE(12) || end64.readUInt32LE(16) || end64.readBigUInt64LE(20) !== BigInt(entries.length) || end64.readBigUInt64LE(28) !== BigInt(entries.length) || end64.readBigUInt64LE(36) !== BigInt(directorySize) || end64.readBigUInt64LE(44) !== BigInt(directoryOffset) || locator.readUInt32LE(0) !== 0x07064b50 || locator.readUInt32LE(4) || locator.readBigUInt64LE(8) !== BigInt(zip64Offset) || locator.readUInt32LE(16) !== 1) invalid();
    signature = await reader.read(4);
  }
  const end = Buffer.concat([signature, await reader.read(18)]);
  const matchesEnd = (value, actual, sentinel) => value === actual || hasZip64 && value === sentinel;
  if (end.readUInt32LE(0) !== 0x06054b50 || end.readUInt16LE(4) || end.readUInt16LE(6) || !matchesEnd(end.readUInt16LE(8), entries.length, 0xffff) || !matchesEnd(end.readUInt16LE(10), entries.length, 0xffff) || !matchesEnd(end.readUInt32LE(12), directorySize, 0xffffffff) || !matchesEnd(end.readUInt32LE(16), directoryOffset, 0xffffffff) || end.readUInt16LE(20) || await reader.available()) invalid();
}
function validatedArtifactStream(source, settings, verifyVideo, limits) {
  const feed = new PassThrough({ highWaterMark: 65536 });
  feed.on('error', () => {});
  let failure;
  const checking = validateArtifact(feed, settings, verifyVideo, limits);
  checking.catch(error => { failure = error; feed.destroy(error); source.destroy(error); });
  return Readable.from((async function* () {
    try {
      for await (const bytes of source) {
        if (failure) throw failure;
        if (!feed.write(bytes)) await once(feed, 'drain');
        yield bytes;
      }
      feed.end(); await checking;
    } finally { feed.destroy(); await checking.catch(() => {}); }
  })(), { objectMode: false });
}
module.exports = { validatedArtifactStream, validateArtifact, crcUpdate };

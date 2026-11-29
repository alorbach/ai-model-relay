'use strict';

// Private building block, NOT permission to publish a partial render. Bytes may
// be emitted before input EOF and before any caller timeout/termination checks.
// Integration MUST stage every byte privately, fully consume and verify this
// output, establish timeout + confirmed container termination, exclude every
// other failure, and only then publish a successful result with at least one
// frame. Any stream error invalidates ALL bytes previously emitted.
// No extraction, filenames from users, video handling, or HTTP/runtime wiring.
const { Readable } = require('stream');
const { validateArtifact, crcUpdate } = require('./render-blender-integrity');
const FRAME_LIMIT = 32 * 1024 ** 2;
// FRAME_LIMIT bounds retained encoded PNG data, not total process memory. The
// parser/validator additionally need bounded stream/zlib buffers and metadata;
// memory use is O(FRAME_LIMIT + frame count), plus buffers owned by the source.
const ARTIFACT_LIMIT = 50 * 1024 ** 3;
class EndOfPrefix extends Error {}
function invalid() { throw Object.assign(new Error('Invalid partial Blender artifact'), { code: 'BLENDER_ARTIFACT_INVALID' }); }
class PrefixReader {
  constructor(source, maximum) { this.source = source[Symbol.asyncIterator](); this.buffer = Buffer.alloc(0); this.offset = 0; this.maximum = maximum; }
  async read(length) {
    const result = Buffer.alloc(length);
    let position = 0;
    while (position < length) {
      if (!this.buffer.length) {
        const next = await this.source.next();
        if (next.done) throw new EndOfPrefix();
        if (!Buffer.isBuffer(next.value) && !(next.value instanceof Uint8Array)) invalid();
        this.buffer = next.value;
        if (!this.buffer.length) continue;
      }
      const count = Math.min(length - position, this.buffer.length);
      this.buffer.copy ? this.buffer.copy(result, position, 0, count) : result.set(this.buffer.subarray(0, count), position);
      this.buffer = this.buffer.subarray(count);
      position += count; this.offset += count;
      if (this.offset > this.maximum) invalid();
    }
    return result;
  }
  async exhausted() {
    try { await this.read(1); return false; } catch (error) { if (error instanceof EndOfPrefix) return true; throw error; }
  }
  async close() { if (this.source.return) await this.source.return(); }
}
function local(name) {
  const header = Buffer.alloc(30), extra = Buffer.alloc(20);
  header.writeUInt32LE(0x04034b50); header.writeUInt16LE(45, 4); header.writeUInt16LE(8, 6);
  header.writeUInt32LE(0xffffffff, 18); header.writeUInt32LE(0xffffffff, 22);
  header.writeUInt16LE(name.length, 26); header.writeUInt16LE(20, 28);
  extra.writeUInt16LE(1); extra.writeUInt16LE(16, 2);
  return Buffer.concat([header, Buffer.from(name), extra]);
}
function descriptor(entry) {
  const bytes = Buffer.alloc(24); bytes.writeUInt32LE(0x08074b50); bytes.writeUInt32LE(entry.crc, 4);
  bytes.writeBigUInt64LE(BigInt(entry.size), 8); bytes.writeBigUInt64LE(BigInt(entry.size), 16); return bytes;
}
function central(entry) {
  const bytes = Buffer.alloc(46 + entry.name.length + 28);
  bytes.writeUInt32LE(0x02014b50); bytes.writeUInt16LE(45, 4); bytes.writeUInt16LE(45, 6); bytes.writeUInt16LE(8, 8);
  bytes.writeUInt32LE(entry.crc, 16); bytes.writeUInt32LE(0xffffffff, 20); bytes.writeUInt32LE(0xffffffff, 24);
  bytes.writeUInt16LE(entry.name.length, 28); bytes.writeUInt16LE(28, 30); bytes.writeUInt32LE(0xffffffff, 42);
  bytes.write(entry.name, 46); const p = 46 + entry.name.length;
  bytes.writeUInt16LE(1, p); bytes.writeUInt16LE(24, p + 2);
  bytes.writeBigUInt64LE(BigInt(entry.size), p + 4); bytes.writeBigUInt64LE(BigInt(entry.size), p + 12); bytes.writeBigUInt64LE(BigInt(entry.offset), p + 20);
  return bytes;
}
function ending(count, directoryOffset, directorySize) {
  const bytes = Buffer.alloc(98);
  bytes.writeUInt32LE(0x06064b50); bytes.writeBigUInt64LE(44n, 4); bytes.writeUInt16LE(45, 12); bytes.writeUInt16LE(45, 14);
  bytes.writeBigUInt64LE(BigInt(count), 24); bytes.writeBigUInt64LE(BigInt(count), 32);
  bytes.writeBigUInt64LE(BigInt(directorySize), 40); bytes.writeBigUInt64LE(BigInt(directoryOffset), 48);
  bytes.writeUInt32LE(0x07064b50, 56); bytes.writeBigUInt64LE(BigInt(directoryOffset + directorySize), 64); bytes.writeUInt32LE(1, 72);
  bytes.writeUInt32LE(0x06054b50, 76); bytes.writeUInt16LE(0xffff, 84); bytes.writeUInt16LE(0xffff, 86);
  bytes.writeUInt32LE(0xffffffff, 88); bytes.writeUInt32LE(0xffffffff, 92); return bytes;
}
async function frame(reader, settings, name) {
  const parts = []; let size = 0, crc = 0xffffffff, chunks = 0, imageStarted = false, imageClosed = false;
  const read = async length => {
    if (size + length > FRAME_LIMIT) invalid();
    const bytes = await reader.read(length); parts.push(bytes); size += length; crc = crcUpdate(crc, bytes); return bytes;
  };
  if ((await read(8)).toString('hex') !== '89504e470d0a1a0a') invalid();
  while (true) {
    const header = await read(8), length = header.readUInt32BE(0), type = header.toString('latin1', 4);
    if (++chunks > 8192 || !/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) || length > FRAME_LIMIT || chunks === 1 && (type !== 'IHDR' || length !== 13)) invalid();
    if (type === 'IHDR' && (chunks !== 1 || length !== 13) || ['acTL', 'fcTL', 'fdAT'].includes(type)) invalid();
    if (type === 'IDAT') { if (imageClosed) invalid(); imageStarted = true; }
    else if (type === 'IEND') { if (length || !imageStarted) invalid(); }
    else if (type !== 'IHDR') {
      if (imageStarted) imageClosed = true;
      if (type[0] === type[0].toUpperCase() || length > 65536) invalid();
    }
    let chunkCrc = crcUpdate(0xffffffff, header.subarray(4));
    let remaining = length;
    while (remaining) {
      const count = Math.min(remaining, 65536), bytes = await read(count);
      chunkCrc = crcUpdate(chunkCrc, bytes); remaining -= count;
      if (type === 'IHDR' && (bytes.readUInt32BE(0) !== settings.width || bytes.readUInt32BE(4) !== settings.height || bytes[8] !== 8 || bytes[9] !== 2 || bytes[10] || bytes[11] || bytes[12])) invalid();
    }
    if ((await read(4)).readUInt32BE(0) !== ((chunkCrc ^ 0xffffffff) >>> 0)) invalid();
    if (type === 'IEND') { if (length) invalid(); break; }
  }
  const entry = { name, size, crc: (crc ^ 0xffffffff) >>> 0, offset: 0 };
  const checkedEntry = { ...entry, name: 'frame-000001.png' };
  const header = local(checkedEntry.name), directory = central(checkedEntry);
  // Reuse the canonical full PNG validator, including bounded streaming zlib,
  // row filters, dimensions, PNG CRCs, IDAT ordering and no APNG/trailing zlib.
  try {
    await validateArtifact(Readable.from([header, ...parts, descriptor(checkedEntry), directory, ending(1, header.length + size + 24, directory.length)]),
      { ...settings, frame_start: 1, frame_end: 1, frame_step: 1, output_format: 'png_zip' });
  } catch {
    // Only this in-memory validation is normalized. Reads from the real source
    // above/below remain outside this catch, preserving cancellation/quota and
    // other source failures instead of misclassifying them as recoverable EOF.
    invalid();
  }
  const actual = await reader.read(24);
  if (!actual.equals(descriptor(entry))) invalid();
  return { entry, parts };
}
// Validate producer central directory without retaining/re-reading image data.
async function directory(reader, entries, firstSignature) {
  const start = reader.offset - 4;
  for (let index = 0; index < entries.length; index++) {
    const signature = index === 0 ? firstSignature : await reader.read(4);
    const h = Buffer.concat([signature, await reader.read(42)]), entry = entries[index];
    const size64 = h.readUInt32LE(24) === 0xffffffff, compressed64 = h.readUInt32LE(20) === 0xffffffff, offset64 = h.readUInt32LE(42) === 0xffffffff;
    const extraLength = 8 * (Number(size64) + Number(compressed64) + Number(offset64));
    if (h.readUInt32LE(0) !== 0x02014b50 || h.readUInt16LE(8) !== 8 || h.readUInt16LE(10) !== 0 || h.readUInt32LE(16) !== entry.crc ||
      !size64 && h.readUInt32LE(24) !== entry.size || !compressed64 && h.readUInt32LE(20) !== entry.size || !offset64 && h.readUInt32LE(42) !== entry.offset ||
      h.readUInt16LE(28) !== entry.name.length || h.readUInt16LE(30) !== (extraLength ? extraLength + 4 : 0) || h.readUInt16LE(32) || h.readUInt16LE(34) ||
      ![0, 0x8000].includes((h.readUInt32LE(38) >>> 16) & 0xf000)) invalid();
    if (!(await reader.read(entry.name.length)).equals(Buffer.from(entry.name))) invalid();
    if (extraLength) {
      const extra = await reader.read(extraLength + 4); if (extra.readUInt16LE(0) !== 1 || extra.readUInt16LE(2) !== extraLength) invalid();
      let position = 4;
      for (const [present, expected] of [[size64, entry.size], [compressed64, entry.size], [offset64, entry.offset]]) if (present) {
        if (extra.readBigUInt64LE(position) !== BigInt(expected)) invalid(); position += 8;
      }
    }
  }
  const size = reader.offset - start;
  let signature = await reader.read(4), has64 = false;
  if (signature.readUInt32LE(0) === 0x06064b50) {
    has64 = true; const offset = reader.offset - 4, end = await reader.read(52), locator = await reader.read(20);
    if (end.readBigUInt64LE(0) !== 44n || end.readUInt32LE(12) || end.readUInt32LE(16) || end.readBigUInt64LE(20) !== BigInt(entries.length) ||
      end.readBigUInt64LE(28) !== BigInt(entries.length) || end.readBigUInt64LE(36) !== BigInt(size) || end.readBigUInt64LE(44) !== BigInt(start) ||
      locator.readUInt32LE(0) !== 0x07064b50 || locator.readUInt32LE(4) || locator.readBigUInt64LE(8) !== BigInt(offset) || locator.readUInt32LE(16) !== 1) invalid();
    signature = await reader.read(4);
  }
  const end = Buffer.concat([signature, await reader.read(18)]), matches = (v, expected, sentinel) => v === expected || has64 && v === sentinel;
  if (end.readUInt32LE(0) !== 0x06054b50 || end.readUInt16LE(4) || end.readUInt16LE(6) || !matches(end.readUInt16LE(8), entries.length, 0xffff) ||
    !matches(end.readUInt16LE(10), entries.length, 0xffff) || !matches(end.readUInt32LE(12), size, 0xffffffff) || !matches(end.readUInt32LE(16), start, 0xffffffff) ||
    end.readUInt16LE(20) || !await reader.exhausted()) invalid();
}
/** Return a backpressured ZIP64 stream of verified complete PNG entries.
 * Ordinary EOF alone may discard an incomplete last entry/directory. Source
 * errors (including timeout exceptions) propagate; never convert them to EOF.
 * Caller must stage output until stream completion, verify the finished ZIP,
 * and gate publication on timeout + confirmed container termination + no other
 * failure. This API enforces none of those external lifecycle conditions.
 * An input containing zero complete frames fails with NO_PARTIAL_FRAMES.
 */
function repackPartialPngZip(source, settings, limits = {}) {
  return Readable.from((async function* () {
    const maximum = limits.max_output_bytes ?? ARTIFACT_LIMIT;
    const count = Math.floor((settings.frame_end - settings.frame_start) / settings.frame_step) + 1;
    const configuredFrameMaximum = limits.max_frames ?? count;
    const frameMaximum = Math.min(configuredFrameMaximum, count);
    if (settings.output_format !== 'png_zip' || !Number.isSafeInteger(count) || count < 1 || count > 3600 ||
      !Number.isSafeInteger(configuredFrameMaximum) || configuredFrameMaximum < 1 || configuredFrameMaximum > 3600 ||
      !Number.isSafeInteger(maximum) || maximum < 1 || maximum > ARTIFACT_LIMIT ||
      !Number.isSafeInteger(settings.width) || settings.width < 1 || settings.width > 3840 || !Number.isSafeInteger(settings.height) || settings.height < 1 || settings.height > 3840 || settings.width * settings.height > 8294400 ||
      !Number.isSafeInteger(settings.frame_start) || settings.frame_start < 1 || !Number.isSafeInteger(settings.frame_end) || settings.frame_end > 1000000 ||
      !Number.isSafeInteger(settings.frame_step) || settings.frame_step < 1) invalid();
    const reader = new PrefixReader(source, maximum), entries = [];
    let outputOffset = 0, inputComplete = false;
    try {
      try {
        while (true) {
          const inputOffset = reader.offset, signature = await reader.read(4);
          if (!entries.length && signature.readUInt32LE(0) === 0x06054b50) {
            if ((await reader.read(18)).some(byte => byte !== 0) || !await reader.exhausted()) invalid();
            break;
          }
          if (signature.readUInt32LE(0) === 0x02014b50) { if (!entries.length) invalid(); await directory(reader, entries, signature); inputComplete = true; break; }
          if (signature.readUInt32LE(0) !== 0x04034b50 || entries.length >= frameMaximum) invalid();
          const name = `frame-${String(entries.length + 1).padStart(6, '0')}.png`, expected = local(name);
          const header = Buffer.concat([signature, await reader.read(26)]);
          header.fill(0, 10, 14); // Producer DOS date/time is not part of the trust contract.
          if (!header.equals(expected.subarray(0, 30))) invalid();
          if (!(await reader.read(expected.length - 30)).equals(expected.subarray(30))) invalid();
          const { entry, parts } = await frame(reader, settings, name);
          entry.offset = inputOffset;
          // Producer offsets and output offsets match because local headers are
          // canonical and PNG bytes/descriptors are preserved exactly.
          if (inputOffset !== outputOffset) invalid();
          entries.push(entry);
          if (limits.on_frame) await limits.on_frame({ frame_count: entries.length, expected_frame_count: count });
          outputOffset += expected.length + entry.size + 24;
          const directoryBytes = entries.reduce((sum, e) => sum + 46 + e.name.length + 28, 0);
          if (outputOffset + directoryBytes + 98 > maximum) invalid();
          yield expected; for (const part of parts) yield part; yield descriptor(entry);
        }
      } catch (error) { if (!(error instanceof EndOfPrefix)) throw error; }
      if (!entries.length) throw Object.assign(new Error('No complete Blender frames'), { code: 'NO_PARTIAL_FRAMES' });
      if (limits.complete_only === true && !inputComplete) invalid();
      if (limits.on_complete) await limits.on_complete({ frame_count: entries.length, input_complete: inputComplete });
      let directorySize = 0;
      for (const entry of entries) { const bytes = central(entry); directorySize += bytes.length; yield bytes; }
      yield ending(entries.length, outputOffset, directorySize);
    } finally { await reader.close(); }
  })(), { objectMode: false, highWaterMark: 65536 });
}
module.exports = { repackPartialPngZip };

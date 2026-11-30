'use strict';

const { createInflate } = require('zlib');
const { once } = require('events');
const CRC_TABLE = Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value >>> 0;
});
function crc32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) value = CRC_TABLE[(value ^ byte) & 255] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

// Restricted producer contract: RGB8, non-interlaced, static PNG, only
// IHDR/contiguous IDAT/IEND. Zlib is streamed into a byte/filter counter;
// decoded pixels are never retained. Both compressed and decoded sizes bound.
async function validateImagePng(data, settings, signal) {
  if (!Buffer.isBuffer(data) || data.length < 57 || data.length > 256 * 1024 ** 2 || !Number.isSafeInteger(settings?.width) || !Number.isSafeInteger(settings?.height) || settings.width < 1 || settings.height < 1 || settings.width > 16384 || settings.height > 16384 || settings.width * settings.height > 64 * 1024 ** 2) return false;
  const rowLength = settings.width * 3 + 1, expectedBytes = rowLength * settings.height;
  let inflated = 0, compressed = 0, problem;
  const inflate = createInflate({ chunkSize: 65536 });
  const fail = () => { throw new Error('invalid_image_png'); };
  const abort = () => inflate.destroy(new Error('cancelled'));
  signal?.addEventListener('abort', abort, { once: true });
  const decoded = (async () => {
    for await (const block of inflate) {
      if (signal?.aborted || inflated + block.length > expectedBytes) fail();
      let offset = (rowLength - inflated % rowLength) % rowLength;
      for (; offset < block.length; offset += rowLength) if (block[offset] > 4) fail();
      inflated += block.length;
    }
  })();
  decoded.catch(error => { problem = error; inflate.destroy(error); });
  try {
    if (signal?.aborted || data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') fail();
    let offset = 8, count = 0, idat = false, ended = false;
    while (offset < data.length && !ended) {
      if (signal?.aborted || ++count > 8192 || offset + 12 > data.length) fail();
      const size = data.readUInt32BE(offset), type = data.toString('latin1', offset + 4, offset + 8), end = offset + 8 + size;
      if (size > 256 * 1024 ** 2 || end + 4 > data.length || crc32(data.subarray(offset + 4, end)) !== data.readUInt32BE(end)) fail();
      const body = data.subarray(offset + 8, end);
      if (type === 'IHDR') {
        if (count !== 1 || size !== 13 || body.readUInt32BE() !== settings.width || body.readUInt32BE(4) !== settings.height || body[8] !== 8 || body[9] !== 2 || body[10] || body[11] || body[12]) fail();
      } else if (type === 'IDAT') {
        if (count === 1) fail();
        idat = true; compressed += size;
        for (let start = 0; start < size; start += 65536) {
          if (signal?.aborted || problem) fail();
          if (!inflate.write(body.subarray(start, start + 65536))) await once(inflate, 'drain');
        }
      } else if (type === 'IEND') { if (size || !idat) fail(); ended = true; }
      else fail();
      offset = end + 4;
    }
    if (!ended || offset !== data.length) fail();
    inflate.end(); await decoded;
    if (problem || signal?.aborted || inflated !== expectedBytes || inflate.bytesWritten !== compressed) fail();
    return true;
  } catch { return false; }
  finally { signal?.removeEventListener('abort', abort); inflate.destroy(); await decoded.catch(() => {}); }
}

module.exports = { validateImagePng, crc32 };

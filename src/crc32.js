'use strict';

const { crc32: nativeCrc32 } = require('zlib');
const table = Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value >>> 0;
});

// crcUpdate accepts and returns the unfinalized CRC state used by ZIP/PNG.
// Node's native API instead accepts and returns finalized CRC values.
function crcUpdate(crc, bytes) {
  if (nativeCrc32) return (nativeCrc32(bytes, (crc ^ 0xffffffff) >>> 0) ^ 0xffffffff) >>> 0;
  for (const byte of bytes) crc = table[(crc ^ byte) & 255] ^ (crc >>> 8);
  return crc >>> 0;
}
function crc32(bytes) { return (crcUpdate(0xffffffff, bytes) ^ 0xffffffff) >>> 0; }

module.exports = { crcUpdate, crc32 };

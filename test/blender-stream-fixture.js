'use strict';
const { deflateSync } = require('zlib');
const { crcUpdate } = require('../src/render-blender-integrity');
function crc(bytes) { return (crcUpdate(0xffffffff, bytes) ^ 0xffffffff) >>> 0; }
function chunk(type, bytes) {
  const header = Buffer.alloc(8); header.writeUInt32BE(bytes.length); header.write(type, 4);
  const footer = Buffer.alloc(4); footer.writeUInt32BE(crc(Buffer.concat([header.subarray(4), bytes])));
  return Buffer.concat([header, bytes, footer]);
}
function png(width, height, pixels) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', pixels || deflateSync(Buffer.alloc((width * 3 + 1) * height))), chunk('IEND', Buffer.alloc(0))]);
}
function zip(entries) {
  const local = [], directory = []; let offset = 0;
  for (const { name, bytes } of entries) {
    const encoded = Buffer.from(name), header = Buffer.alloc(30), extra = Buffer.alloc(20), descriptor = Buffer.alloc(24), central = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(45, 4); header.writeUInt16LE(8, 6); header.writeUInt32LE(0xffffffff, 18); header.writeUInt32LE(0xffffffff, 22); header.writeUInt16LE(encoded.length, 26); header.writeUInt16LE(20, 28);
    extra.writeUInt16LE(1); extra.writeUInt16LE(16, 2);
    descriptor.writeUInt32LE(0x08074b50); descriptor.writeUInt32LE(crc(bytes), 4); descriptor.writeBigUInt64LE(BigInt(bytes.length), 8); descriptor.writeBigUInt64LE(BigInt(bytes.length), 16);
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(45, 4); central.writeUInt16LE(45, 6); central.writeUInt16LE(8, 8); central.writeUInt32LE(crc(bytes), 16); central.writeUInt32LE(bytes.length, 20); central.writeUInt32LE(bytes.length, 24); central.writeUInt16LE(encoded.length, 28); central.writeUInt32LE(offset, 42);
    local.push(header, encoded, extra, bytes, descriptor); directory.push(central, encoded);
    offset += header.length + encoded.length + extra.length + bytes.length + descriptor.length;
  }
  const central = Buffer.concat(directory), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, central, end]);
}
module.exports = { png, zip, chunk };

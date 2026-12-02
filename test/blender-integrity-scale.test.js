'use strict';
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const { Readable } = require('stream');
const { zip, png } = require('./blender-stream-fixture');
const { validateArtifact } = require('../src/render-blender-integrity');
const settings = { width: 64, height: 64, frame_start: 1, frame_end: 1, frame_step: 1, fps: 30, output_format: 'png_zip' };
// Exercise real ZIP metadata parsing with virtual payloads. Physical PNG, CRC,
// inflate and frame-count checks run separately below and in integrity.test.js.
class VirtualReader {
  constructor(input, maximum) { this.input = input; this.offset = 0; this.cursor = 0; this.maximum = maximum; }
  async read(length) {
    const result = this.input.bytes.subarray(this.cursor, this.cursor + length);
    if (result.length !== length) throw new Error('Truncated virtual archive');
    this.cursor += length; this.offset += length;
    if (this.offset > this.maximum) throw new Error('Output limit');
    return result;
  }
  async available() { return this.input.bytes.length - this.cursor; }
}
function virtualArchive(size, corruptOffset = false, end64 = true) {
  const local = [], central = []; let offset = 0;
  // Three virtual entries cross both >4GiB entry size and >4GiB local offsets.
  for (let i = 1; i <= 3; i++) {
    const name = Buffer.from(`frame-${String(i).padStart(6, '0')}.png`);
    const h = Buffer.alloc(30), extra = Buffer.alloc(20), d = Buffer.alloc(24), c = Buffer.alloc(46), ce = Buffer.alloc(28);
    h.writeUInt32LE(0x04034b50); h.writeUInt16LE(45,4); h.writeUInt16LE(8,6); h.writeUInt32LE(0xffffffff,18); h.writeUInt32LE(0xffffffff,22); h.writeUInt16LE(name.length,26); h.writeUInt16LE(20,28);
    extra.writeUInt16LE(1); extra.writeUInt16LE(16,2);
    d.writeUInt32LE(0x08074b50); d.writeUInt32LE(0xffffffff,4); d.writeBigUInt64LE(BigInt(size),8); d.writeBigUInt64LE(BigInt(size),16);
    c.writeUInt32LE(0x02014b50); c.writeUInt16LE(45,4); c.writeUInt16LE(45,6); c.writeUInt16LE(8,8); c.writeUInt32LE(0xffffffff,16); c.writeUInt32LE(0xffffffff,20); c.writeUInt32LE(0xffffffff,24); c.writeUInt16LE(name.length,28); c.writeUInt16LE(28,30); c.writeUInt32LE(0xffffffff,42);
    ce.writeUInt16LE(1); ce.writeUInt16LE(24,2); ce.writeBigUInt64LE(BigInt(size),4); ce.writeBigUInt64LE(BigInt(size),12); ce.writeBigUInt64LE(BigInt(offset + (corruptOffset ? 1 : 0)),20);
    local.push(h,name,extra,d); central.push(c,name,ce); offset += h.length+name.length+extra.length+size+d.length;
  }
  const directory = Buffer.concat(central), z = Buffer.alloc(56), loc = Buffer.alloc(20), end = Buffer.alloc(22);
  z.writeUInt32LE(0x06064b50); z.writeBigUInt64LE(44n,4); z.writeUInt16LE(45,12); z.writeUInt16LE(45,14); z.writeBigUInt64LE(3n,24); z.writeBigUInt64LE(3n,32); z.writeBigUInt64LE(BigInt(directory.length),40); z.writeBigUInt64LE(BigInt(offset),48);
  loc.writeUInt32LE(0x07064b50); loc.writeBigUInt64LE(BigInt(offset+directory.length),8); loc.writeUInt32LE(1,16);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(3,8); end.writeUInt16LE(3,10); end.writeUInt32LE(directory.length,12); end.writeUInt32LE(0xffffffff,16);
  return { bytes: Buffer.concat([...local,directory,...(end64 ? [z,loc] : []),end]), size };
}
(async () => {
  const module = { exports: {} };
  let source = fs.readFileSync(require.resolve('../src/render-blender-integrity'), 'utf8');
  source = source.replace('new Reader(stream, maximum)', 'new VirtualReader(stream, maximum)');
  source += '\npng = async (reader, settings, record) => { reader.offset += reader.input.size; if (reader.offset > reader.maximum) invalid(); record({length:reader.input.size}); }; crcUpdate = () => 0;';
  const sourceRequire = id => id === './crc32' ? require('../src/crc32') : require(id);
  vm.runInNewContext(source, { require: sourceRequire, module, Buffer, VirtualReader });
  const validate = module.exports.validateArtifact, large = 4 * 1024 ** 3 + 1024;
  await validate(virtualArchive(large), {...settings,frame_end:3});
  await assert.rejects(validate(virtualArchive(large,true), {...settings,frame_end:3}));
  await assert.rejects(validate(virtualArchive(large,false,false), {...settings,frame_end:3}));
  await assert.rejects(validate(virtualArchive(large), {...settings,frame_end:3}, null, {max_output_bytes: 10 * 1024 ** 3}));
  const image = png(64,64), bytes = zip(Array.from({length:3600},(_,i)=>({name:`frame-${String(i+1).padStart(6,'0')}.png`,bytes:image})));
  await validateArtifact(Readable.from([bytes]), {...settings,frame_end:3600});
  await assert.rejects(validateArtifact(Readable.from([bytes]), {...settings,frame_end:3601}));
  await assert.rejects(validateArtifact(Readable.from([bytes]), {...settings,frame_end:3600}, null, {max_output_bytes:bytes.length-1}));
  console.log('Virtual ZIP64 >4GiB sizes/offsets/sentinels, output quotas and 3600 real PNG frames passed.');
})().catch(error => {console.error(error);process.exitCode=1;});

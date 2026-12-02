'use strict';
const assert = require('assert');
const { Readable } = require('stream');
const { deflateSync } = require('zlib');
const fs = require('fs');
const vm = require('vm');
const { png, zip, chunk } = require('./blender-stream-fixture');
const { validateArtifact, validatedArtifactStream } = require('../src/render-blender-integrity');
const settings = { width: 64, height: 64, frame_start: 1, frame_end: 1, frame_step: 1, fps: 30, output_format: 'png_zip' };
const image = png(64, 64);
const entry = bytes => [{ name: 'frame-000001.png', bytes }];
function fragmented(bytes) { return Readable.from((async function* () { for (let i = 0; i < bytes.length; i += 7) yield bytes.subarray(i, i + 7); })()); }
(async () => {
  // Both implementations retain the raw-state streaming API and finalized CRC.
  const crcSource = fs.readFileSync(require.resolve('../src/crc32'), 'utf8');
  const fallbackModule = { exports: {} };
  vm.runInNewContext(crcSource, { module: fallbackModule, require: id => id === 'zlib' ? {} : require(id) });
  const implementations = [require('../src/crc32'), fallbackModule.exports];
  for (const { crc32, crcUpdate } of implementations) {
    const vector = Buffer.from('123456789');
    assert.strictEqual(crc32(vector), 0xcbf43926);
    assert.strictEqual(crc32(Buffer.alloc(0)), 0);
    let crc = 0xffffffff;
    for (const part of [vector.subarray(0, 3), Buffer.alloc(0), vector.subarray(3)]) crc = crcUpdate(crc, part);
    assert.strictEqual((crc ^ 0xffffffff) >>> 0, 0xcbf43926);
  }
  for (const seed of [0, 1, 0x12345678, 0xffffffff]) {
    const bytes = Buffer.from(Array.from({ length: 1024 }, (_, i) => (i * 73 + 19) & 255));
    assert.strictEqual(implementations[0].crcUpdate(seed, bytes), implementations[1].crcUpdate(seed, bytes));
  }
  const valid = zip(entry(image));
  await validateArtifact(fragmented(valid), settings, () => { throw new Error('No video expected'); });
  const output = [];
  for await (const bytes of validatedArtifactStream(fragmented(valid), settings)) output.push(bytes);
  assert.deepStrictEqual(Buffer.concat(output), valid);
  const corrupt = Buffer.from(valid); corrupt[100] ^= 1;
  const badFilter = Buffer.alloc((64 * 3 + 1) * 64); badFilter[0] = 5;
  const bomb = png(64, 64, deflateSync(Buffer.alloc(64 * 1024 * 1024)));
  for (const type of ['acTL', 'fcTL', 'fdAT']) {
    const animated = Buffer.concat([image.subarray(0, 33), chunk(type, Buffer.alloc(8)), image.subarray(33)]);
    await assert.rejects(validateArtifact(fragmented(zip(entry(animated))), settings));
  }
  for (const bytes of [Buffer.from('forged fd3 output'), valid.subarray(0, -1), Buffer.concat([valid, Buffer.from('trailer')]), corrupt,
    zip([{ name: '../frame-000001.png', bytes: image }]), zip([...entry(image), ...entry(image)]), zip(entry(png(65, 64))),
    zip(entry(png(64, 64, deflateSync(badFilter)))), zip(entry(bomb)), zip(entry(png(64, 64, Buffer.concat([deflateSync(Buffer.alloc((64 * 3 + 1) * 64)), Buffer.from('zlib trailer')]))))]) {
    await assert.rejects(validateArtifact(fragmented(bytes), settings));
  }
  // A structurally plausible forged MP4 still must pass a clean decoder.
  const box = (type, bytes) => { const header = Buffer.alloc(8); header.writeUInt32BE(bytes.length + 8); header.write(type, 4); return Buffer.concat([header, bytes]); };
  const fakeMp4 = Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('moov', Buffer.alloc(0)), box('mdat', Buffer.alloc(12))]);
  let verified = 0;
  const rejectVideo = async (s, stream) => { verified++; for await (const bytes of stream) {} return { success: false, termination_confirmed: true }; };
  await assert.rejects(validateArtifact(fragmented(fakeMp4), { ...settings, output_format: 'mp4' }, rejectVideo));
  await assert.rejects(validateArtifact(fragmented(zip([...entry(image), { name: 'animation.mp4', bytes: fakeMp4 }])), { ...settings, output_format: 'both' }, rejectVideo));
  assert.strictEqual(verified, 2);
  const bigMp4 = Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('moov', Buffer.alloc(0)), box('mdat', Buffer.alloc(1024 * 1024))]);
  let total = 0;
  await validateArtifact(Readable.from([bigMp4]), { ...settings, output_format: 'mp4' }, async (s, stream) => {
    for await (const bytes of stream) { total += bytes.length; await new Promise(resolve => setImmediate(resolve)); }
    return { success: true };
  });
  assert.strictEqual(total, bigMp4.length);
  await assert.rejects(validateArtifact(Readable.from([bigMp4]), { ...settings, output_format: 'mp4' }, async () => ({ success: true })));
  await assert.rejects(validateArtifact(Readable.from([bigMp4]), { ...settings, output_format: 'mp4' }, async () => { throw new Error('decoder failed'); }));
  console.log('Streaming integrity: valid fragmented ZIP/PNG, exact output, CRC/metadata/count/path/trailer failures, bounded inflate bombs and clean-verifier MP4 rejection passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

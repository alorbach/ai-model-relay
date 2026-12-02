'use strict';
const assert = require('assert');
const { Readable, Writable } = require('stream');
const { pipeline } = require('stream/promises');
const { deflateSync } = require('zlib');
const { png, zip, chunk } = require('./blender-stream-fixture');
const { validateArtifact } = require('../src/render-blender-integrity');
const { repackPartialPngZip } = require('../src/render-blender-partial');
const settings = { width: 4, height: 4, frame_start: 1, frame_end: 2, frame_step: 1, output_format: 'png_zip' };
const image = png(4, 4), name = n => `frame-${String(n).padStart(6, '0')}.png`;
const input = zip([1, 2].map(n => ({ name: name(n), bytes: image })));
const entrySize = 30 + name(1).length + 20 + image.length + 24;
function source(bytes) { return Readable.from((async function* () { for (let i = 0; i < bytes.length; i += 7) yield bytes.subarray(i, i + 7); })()); }
async function collect(bytes, options = {}, config = settings) {
  const parts = [];
  for await (const part of repackPartialPngZip(source(bytes), config, options)) parts.push(part);
  return Buffer.concat(parts);
}
async function valid(bytes, frames) { await validateArtifact(source(bytes), { ...settings, frame_end: frames }); }
(async () => {
  // Every possible EOF boundary, including descriptor bytes and torn directory.
  for (let end = 0; end <= input.length; end++) {
    if (end < entrySize) await assert.rejects(collect(input.subarray(0, end)), { code: 'NO_PARTIAL_FRAMES' });
    else await valid(await collect(input.subarray(0, end)), end < entrySize * 2 ? 1 : 2);
  }
  const timed = Buffer.from(input); timed.writeUInt32LE(0x12345678, 10);
  await assert.rejects(collect(zip([])), { code: 'NO_PARTIAL_FRAMES' });
  await valid(await collect(timed), 2);
  // Paths, duplicate/extra entries, malformed PNG and checksum disagreements
  // fail the entire staged result even when one earlier frame was emitted.
  for (const bad of [
    zip([{ name: '../frame-000001.png', bytes: image }]),
    zip([{ name: name(1), bytes: image }, { name: name(1), bytes: image }]),
    zip([1, 2, 3].map(n => ({ name: name(n), bytes: image }))),
    zip([{ name: name(1), bytes: png(5, 4) }]),
    zip([{ name: name(1), bytes: Buffer.from('not png') }]),
    Buffer.concat([input, Buffer.from('trailer')]),
  ]) await assert.rejects(collect(bad), { code: 'BLENDER_ARTIFACT_INVALID' });
  for (const offset of [30 + name(1).length + 20 + 29, entrySize - 20, entrySize * 2 + 16]) {
    const corrupt = Buffer.from(input); corrupt[offset] ^= 1;
    await assert.rejects(collect(corrupt), { code: 'BLENDER_ARTIFACT_INVALID' });
  }
  const centralCompressionMismatch = Buffer.from(input);
  centralCompressionMismatch.writeUInt16LE(8, entrySize * 2 + 10);
  await assert.rejects(collect(centralCompressionMismatch), { code: 'BLENDER_ARTIFACT_INVALID' });
  const badFilter = Buffer.alloc((4 * 3 + 1) * 4); badFilter[0] = 5;
  for (const bytes of [png(4, 4, deflateSync(badFilter)), png(4, 4, deflateSync(Buffer.alloc(1024 * 1024))),
    Buffer.concat([image.subarray(0, 33), chunk('acTL', Buffer.alloc(8)), image.subarray(33)]),
    png(4, 4, Buffer.concat([deflateSync(Buffer.alloc(52)), Buffer.from('trailing compressed data')]))]) {
    await assert.rejects(collect(zip([{ name: name(1), bytes }])), { code: 'BLENDER_ARTIFACT_INVALID' });
  }
  // ZIP and PNG checksums are valid; the zlib payload itself is invalid. Native
  // decoder errors must become the same integrity error as malformed metadata.
  await assert.rejects(collect(zip([{ name: name(1), bytes: png(4, 4, Buffer.from('invalid zlib payload')) }])), { code: 'BLENDER_ARTIFACT_INVALID' });
  const badHeader = Buffer.from(input.subarray(0, entrySize + 30)); badHeader.writeUInt16LE(50000, entrySize + 26);
  await assert.rejects(collect(badHeader), { code: 'BLENDER_ARTIFACT_INVALID' });
  await assert.rejects(collect(input, { max_frames: 1 }), { code: 'BLENDER_ARTIFACT_INVALID' });
  await valid(await collect(input.subarray(0, entrySize), { max_frames: 1 }), 1);
  await valid(await collect(input, { max_frames: 3600 }), 2);
  await valid(await collect(zip([{ name: name(1), bytes: image }]), { max_frames: 300 }, { ...settings, frame_end: 1 }), 1);
  await valid(await collect(zip([1, 2, 3].map(n => ({ name: name(n), bytes: image }))), { max_frames: 3600 }, { ...settings, frame_end: 3 }), 3);
  const manyFrames = zip(Array.from({ length: 100 }, (_, i) => ({ name: name(i + 1), bytes: image })));
  const manySettings = { ...settings, frame_end: 100 };
  const manyOutput = await collect(manyFrames, {}, manySettings);
  await valid(manyOutput, 100);
  assert.deepStrictEqual(await collect(manyFrames, { max_output_bytes: manyOutput.length }, manySettings), manyOutput);
  await assert.rejects(collect(manyFrames, { max_output_bytes: manyOutput.length - 1 }, manySettings), { code: 'BLENDER_ARTIFACT_INVALID' });
  await assert.rejects(collect(input, { max_output_bytes: entrySize }), { code: 'BLENDER_ARTIFACT_INVALID' });
  await assert.rejects(collect(input, {}, { ...settings, output_format: 'both' }), { code: 'BLENDER_ARTIFACT_INVALID' });
  await assert.rejects(collect(input.subarray(0, entrySize), { complete_only: true }), { code: 'BLENDER_ARTIFACT_INVALID' });
  let completed;
  await valid(await collect(input, { complete_only: true, on_complete(report) { completed = report; } }), 2);
  assert.deepStrictEqual(completed, { frame_count: 2, input_complete: true });
  const progress = [];
  await valid(await collect(input, { on_frame(report) { progress.push(report); } }), 2);
  assert.deepStrictEqual(progress, [
    { frame_count: 1, expected_frame_count: 2 },
    { frame_count: 2, expected_frame_count: 2 },
  ]);
  const corruptSecond = Buffer.from(input); corruptSecond[entrySize + 30 + name(2).length + 20 + 29] ^= 1;
  const beforeFailure = [];
  await assert.rejects(collect(corruptSecond, { on_frame(report) { beforeFailure.push(report.frame_count); } }), { code: 'BLENDER_ARTIFACT_INVALID' });
  assert.deepStrictEqual(beforeFailure, [1]);
  // A source failure cannot be treated as truncation, even after a valid frame.
  const failure = Object.assign(new Error('quota'), { code: 'QUOTA_EXCEEDED' });
  const failedSource = Readable.from((async function* () { yield input.subarray(0, entrySize); throw failure; })());
  await assert.rejects(async () => { for await (const bytes of repackPartialPngZip(failedSource, settings)) {} }, { code: 'QUOTA_EXCEEDED' });
  const sourceDecoderError = Object.assign(new Error('source decoder error'), { code: 'Z_DATA_ERROR' });
  const failedDecoderSource = Readable.from((async function* () { yield input.subarray(0, entrySize + 30); throw sourceDecoderError; })());
  await assert.rejects(async () => { for await (const bytes of repackPartialPngZip(failedDecoderSource, settings)) {} }, error => error === sourceDecoderError);
  // Backpressure: consuming no output cannot read arbitrary future frames.
  const many = zip(Array.from({ length: 1000 }, (_, i) => ({ name: name(i + 1), bytes: image })));
  let read = 0;
  const feed = Readable.from((async function* () { for (let i = 0; i < many.length; i += 256) { read += 256; yield many.subarray(i, i + 256); } })(), { highWaterMark: 256, objectMode: false });
  const stream = repackPartialPngZip(feed, { ...settings, frame_end: 1000 });
  stream.read(1);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert(read < many.length / 2, `read ahead ${read}/${many.length}`);
  stream.destroy();
  // Delayed writes still yield a completely verified ZIP.
  const parts = [];
  await pipeline(repackPartialPngZip(source(input), settings), new Writable({ highWaterMark: 1, write(bytes, encoding, done) { parts.push(Buffer.from(bytes)); setImmediate(done); } }));
  await valid(Buffer.concat(parts), 2);
  console.log('Partial ZIP: every EOF byte boundary, PNG/ZIP CRC and dimensions, paths/count/limits, errors and backpressure passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

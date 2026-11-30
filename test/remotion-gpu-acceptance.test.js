'use strict';
const assert = require('assert');
const { validVideo, softwareRejected, hardwareAccepted } = require('../scripts/remotion-gpu-acceptance');
const metadata = { streams: [{ codec_type: 'video', codec_name: 'h264', width: 128, height: 128, pix_fmt: 'yuv420p', r_frame_rate: '30/1', nb_read_frames: '30' }], format: { duration: '1.000000' } };
assert.strictEqual(validVideo(metadata), true);
for (const change of [{ width: 1920 }, { height: 720 }, { codec_name: 'vp9' }, { pix_fmt: 'yuv444p' }, { r_frame_rate: '24/1' }, { nb_read_frames: '29' }]) {
  assert.strictEqual(validVideo({ ...metadata, streams: [{ ...metadata.streams[0], ...change }] }), false);
}
for (const invalid of [null, {}, { streams: {} }, { ...metadata, streams: [...metadata.streams, ...metadata.streams] },
  { ...metadata, format: { duration: '2.0' } }, { ...metadata, format: {} }]) assert.strictEqual(validVideo(invalid), false);
const rejected = { mode: 'swangle', gpu: { auxAttributes: { glRenderer: 'ANGLE (SwiftShader Device)' } }, hardware_guard_accepted: false, hardware_guard_error: 'hardware-webgl-required' };
assert.strictEqual(softwareRejected([rejected]), true);
for (const invalid of [null, [], [{ ...rejected, hardware_guard_accepted: true }], [{ ...rejected, hardware_guard_error: 'unrelated-page-api-failure' }],
  [{ ...rejected, mode: 'angle' }], [{ ...rejected, gpu: { auxAttributes: { glRenderer: 'NVIDIA hardware' } } }]]) assert.strictEqual(softwareRejected(invalid), false);
const accepted = { results: { hardware_probe: { success: true }, render: { success: true }, independent_output_verified: true, software_fallback_rejection_verified: true },
  cleanup: { containers_absent: true, cli_processes_closed: true, daemon_mutations_confirmed: true, owned_image_tag_removed: true } };
assert.strictEqual(hardwareAccepted(accepted), true);
assert.strictEqual(hardwareAccepted({ ...accepted, failure: 'MP4 save failed after verification: ENOSPC' }), false,
  'Output verification and complete cleanup cannot override a later artifact-save failure');
assert.strictEqual(hardwareAccepted({ ...accepted, failure: 'acceptance operation failed' }), false);
assert.strictEqual(hardwareAccepted({ ...accepted, cleanup: { ...accepted.cleanup, owned_image_tag_removed: false } }), false);
assert.strictEqual(hardwareAccepted({ ...accepted, cleanup: {} }), false, 'An empty cleanup record proves nothing');
assert.strictEqual(hardwareAccepted({ ...accepted, cleanup: undefined }), false);
for (const key of Object.keys(accepted.cleanup)) {
  const incomplete = { ...accepted.cleanup };
  delete incomplete[key];
  assert.strictEqual(hardwareAccepted({ ...accepted, cleanup: incomplete }), false, `Missing cleanup field ${key}`);
  for (const invalid of ['true', 1, null, false]) {
    assert.strictEqual(hardwareAccepted({ ...accepted, cleanup: { ...accepted.cleanup, [key]: invalid } }), false, `Non-boolean cleanup field ${key}`);
  }
}
assert.strictEqual(hardwareAccepted(null), false);
console.log('Independent render metadata, software rejection and post-verification failure gate tests passed.');

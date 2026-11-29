'use strict';
const assert = require('assert/strict');
const { Readable } = require('stream');
const { createUpscaleSandbox, validateUpscaleSettings, LIMITS, MODELS } = require('../src/upscale-sandbox');

(async () => {
  for (const scale of [2, 4]) {
    assert.deepEqual(validateUpscaleSettings({ scale }), { scale, model: MODELS[scale] });
    assert.deepEqual(validateUpscaleSettings({ scale, model: MODELS[scale] }), { scale, model: MODELS[scale] });
  }
  for (const value of [null, [], {}, { scale: '2' }, { scale: 3 }, { scale: 2, model: MODELS[4] },
    { scale: 2, source_path: 'host.mp4' }, { scale: 2, device: 'cpu' }, { scale: 2, script: 'arbitrary.py' }]) {
    assert.equal(validateUpscaleSettings(value), null);
  }
  // There is deliberately no flag, image ID or injected spawn that can unlock
  // this entry point before real isolation/GPU/media acceptance is reviewed.
  let launched = false;
  const worker = createUpscaleSandbox({ enabled: true, verified: true, spawn() { launched = true; } });
  const availability = worker.availability();
  assert.equal(availability.operational, false);
  assert.equal(availability.enabled, false);
  assert.equal(availability.connected, false);
  assert.equal(availability.verified, false);
  assert.equal(availability.gpu_memory_isolated, false);
  availability.limits.frames = Infinity;
  availability.models[2] = 'arbitrary';
  assert.equal(worker.availability().limits.frames, LIMITS.frames);
  assert.equal(worker.availability().models[2], MODELS[2]);
  let read = false;
  const input = new Readable({ read() { read = true; this.push(Buffer.alloc(1)); } });
  assert.deepEqual(await worker.run({ scale: 2 }, {}, input), {
    success: false, code: 'upscale_sandbox_disabled', termination_confirmed: true,
  });
  assert.equal(input.destroyed, true);
  assert.equal(read, false);
  assert.equal(launched, false);
  assert.equal((await worker.run({ scale: 2, network: true })).code, 'upscale_payload_invalid');
  console.log('upscale-sandbox tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });

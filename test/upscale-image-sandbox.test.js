'use strict';
const assert = require('assert');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createUpscaleImageSandbox, validateImageUpscalePayload, parseImageResult, IMAGE_ID, WEIGHTS, PROFILES } = require('../src/upscale-image-sandbox');
const { png } = require('../scripts/upscale-image-acceptance');
const { validateImagePng, crc32 } = require('../src/upscale-image-integrity');
const zlib = require('zlib');
const { APISR_MODEL, createRestrictedUseAcknowledgement, hasRestrictedUseAcknowledgement, imageModelAdmission } = require('../src/upscale-image-consent');
const payload = { source_bytes: Buffer.from('source'), source_mime_type: 'image/png', model: 'model-relay:local-upscale:realesrgan-x2plus', scale: 2,
  output_policy: 'retain_native_x2', crop_pixels: { left: 2, top: 1, right: 5, bottom: 6, width: 3, height: 5 },
  target_print: { width: 5, height: 8 }, output_print: { width: 6, height: 10 } };
function resultFrame(settings, data = png(settings.output_print.width, settings.output_print.height)) {
  const metadata = { success: true, output: { ...settings.output_print, mime_type: 'image/png', byte_size: data.length, checksum: crypto.createHash('sha256').update(data).digest('hex') },
    provenance: { model_id: settings.model, native_scale: settings.scale, weight_checksum: WEIGHTS[settings.scale], downsampler: 'none', precision: 'fp16', tile: 128, cuda_device: 'synthetic-test-only' } };
  const header = Buffer.from(JSON.stringify(metadata)), length = Buffer.alloc(4); length.writeUInt32BE(header.length);
  return Buffer.concat([length, header, data]);
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  const settings = validateImageUpscalePayload(payload);
  assert.ok(settings); assert.ok(await parseImageResult(resultFrame(settings), settings));
  assert.strictEqual(Object.keys(PROFILES).length, 8);
  const futureMigratedApisr = { ...PROFILES[APISR_MODEL], image_verified: true };
  assert.strictEqual(imageModelAdmission(PROFILES[APISR_MODEL], null), 'legacy');
  for (const absent of [null, true, { accept_restricted: true }, { academic_only: true }]) {
    assert.strictEqual(imageModelAdmission(futureMigratedApisr, absent), 'acknowledgement_required');
  }
  assert.strictEqual(createRestrictedUseAcknowledgement(APISR_MODEL, false), null);
  const consent = createRestrictedUseAcknowledgement(APISR_MODEL, true);
  assert.strictEqual(imageModelAdmission(futureMigratedApisr, consent), 'sandbox');
  for (const changed of [{ ...consent, model_id: 'another-model' }, { ...consent, restrictions_version: 'obsolete' }, { ...consent, accepted: false }, { ...consent, accepted_at: 'invalid' }, { ...consent, accepted_at: '2999-01-01T00:00:00Z' }]) {
    assert.strictEqual(hasRestrictedUseAcknowledgement(APISR_MODEL, changed), false);
  }
  for (const profile of Object.values(PROFILES)) {
    const candidate = { ...payload, model: profile.id, scale: profile.scale,
      output_policy: `retain_native_x${profile.scale}`,
      output_print: { width: 3 * profile.scale, height: 5 * profile.scale } };
    const valid = validateImageUpscalePayload(candidate);
    assert.strictEqual(!!valid, !!profile.checksum, profile.id);
    if (valid && !profile.image_verified) {
      let spawned = false;
      const blocked = createUpscaleImageSandbox({ spawn: () => { spawned = true; } });
      assert.strictEqual((await blocked.run(candidate)).code, 'local_upscale_sandbox_model_unavailable');
      assert.strictEqual(spawned, false, 'Unverified image models must never launch host/container work.');
      // Matching scale alone cannot admit another model's checkpoint provenance.
      assert.strictEqual(await parseImageResult(resultFrame(valid), valid), null);
    }
  }
  for (const bad of [{ ...payload, model: 'model-relay:local-upscale:drct-classical-x2' }, { ...payload, scale: 4 }, { ...payload, source_mime_type: 'image/svg+xml' }, { ...payload, source_bytes: Buffer.alloc(0) }, { ...payload, crop_pixels: { ...payload.crop_pixels, width: 4 } }, { ...payload, target_print: { width: 20, height: 1 } }, { ...payload, output_print: { width: 6, height: NaN } }, { ...payload, crop_pixels: { ...payload.crop_pixels, left: -1 } }]) assert.strictEqual(validateImageUpscalePayload(bad), null);
  const corrupted = resultFrame(settings); corrupted[corrupted.length - 1] ^= 1; assert.strictEqual(await parseImageResult(corrupted, settings), null);
  const mismatch = { ...settings, output_print: { width: 8, height: 10 } }; assert.strictEqual(await parseImageResult(resultFrame(settings), mismatch), null);
  const chunk = (type, data) => {
    const size = Buffer.alloc(4), crc = Buffer.alloc(4), label = Buffer.from(type, 'latin1');
    size.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(Buffer.concat([label, data])));
    return Buffer.concat([size, label, data, crc]);
  };
  const original = png(6, 10), header = original.subarray(0, 33), ending = original.subarray(-12);
  const rows = Buffer.alloc((6 * 3 + 1) * 10);
  const idat = value => chunk('IDAT', zlib.deflateSync(value));
  const wrongFilter = Buffer.from(rows); wrongFilter[0] = 5;
  const brokenCrc = Buffer.from(original); brokenCrc[29] ^= 1;
  const alteredType = Buffer.from('IDAT'); alteredType[0] |= 128;
  for (const bad of [
    Buffer.concat([header, ending]), // no IDAT
    original.subarray(0, -1), // truncated IEND
    original.subarray(0, 33), // signature and IHDR only
    Buffer.concat([original, Buffer.from('trailing')]),
    brokenCrc,
    Buffer.concat([header, chunk('IDAT', Buffer.from('invalid zlib')), ending]),
    Buffer.concat([header, idat(rows.subarray(1)), ending]),
    Buffer.concat([header, idat(Buffer.concat([rows, Buffer.alloc(1)])), ending]),
    Buffer.concat([header, idat(wrongFilter), ending]),
    Buffer.concat([header, chunk('IDAT', zlib.deflateSync(rows).subarray(0, -1)), ending]),
    Buffer.concat([header, chunk('IDAT', Buffer.concat([zlib.deflateSync(rows), zlib.deflateSync(rows)])), ending]),
    Buffer.concat([header, chunk(alteredType.toString('latin1'), zlib.deflateSync(rows)), ending]),
    Buffer.concat([header, chunk('acTL', Buffer.alloc(8)), idat(rows), ending]),
  ]) {
    assert.strictEqual(await validateImagePng(bad, settings.output_print), false);
    // Matching metadata checksum cannot bypass full PNG verification.
    assert.strictEqual(await parseImageResult(resultFrame(settings, bad), settings), null);
  }
  let calls = 0;
  const disabled = createUpscaleImageSandbox({ spawn: () => calls++ });
  assert.strictEqual((await disabled.run(payload)).code, 'local_upscale_sandbox_disabled'); assert.strictEqual(calls, 0);
  assert.strictEqual(createUpscaleImageSandbox({ enabled: true, dockerExecutable: process.execPath, imageId: 'mutable:tag' }).availability().execution_configured, false);
  assert.strictEqual(createUpscaleImageSandbox({ enabled: true, dockerExecutable: process.execPath, imageId: IMAGE_ID, platform: 'linux', arch: 'arm64' }).availability().execution_configured, false);
  for (const mode of ['success', 'cancel', 'timeout', 'unconfirmed', 'cli-unconfirmed', 'failed-create', 'invalid-frame', 'invalid-state']) {
    const controller = new AbortController(); let started = false, removing = false, settled = false, createArgs;
    const spawn = (exe, raw, options) => {
      assert.strictEqual(exe, process.execPath); assert.strictEqual(options.shell, false); assert.strictEqual(options.windowsHide, true);
      assert.strictEqual(options.env.DOCKER_HOST, undefined); assert.strictEqual(options.env.HTTP_PROXY, undefined);
      const args = raw.slice(2), child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdin.resume(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => { child.stdin.destroy(); child.stdout.destroy(); if (mode !== 'cli-unconfirmed') setImmediate(() => child.emit('close', -1)); };
      setImmediate(() => {
        const end = (bytes, code = 0) => { child.stdout.end(bytes); child.emit('close', code); };
        if (args[1] === 'create') { createArgs = args; end(mode === 'failed-create' ? '' : 'a'.repeat(64), mode === 'failed-create' ? 1 : 0); }
        else if (args[1] === 'start') {
          started = true;
          if (!['cancel', 'timeout', 'cli-unconfirmed'].includes(mode)) {
            const finish = () => end(mode === 'invalid-frame' ? Buffer.from('bad') : resultFrame(settings));
            if (child.stdin.readableEnded) finish(); else child.stdin.once('end', finish);
          }
        } else if (args[1] === 'inspect') end(JSON.stringify({ Running: false, Status: 'exited', ExitCode: mode === 'invalid-state' ? 1 : 0, OOMKilled: false }));
        else if (args[1] === 'rm') { removing = true; setTimeout(() => end('', mode === 'unconfirmed' ? 1 : 0), 20); }
        else if (args[1] === 'ls') end('', mode === 'unconfirmed' ? 1 : 0);
        else throw new Error('unexpected');
      });
      return child;
    };
    const sandbox = createUpscaleImageSandbox({ enabled: true, dockerExecutable: process.execPath, imageId: IMAGE_ID, timeoutMs: 60, stopGraceMs: 20, spawn });
    const pending = sandbox.run(payload, { signal: controller.signal, jobId: 'unit' }).then(value => { settled = true; return value; });
    if (mode === 'cancel') { while (!started) await delay(1); controller.abort(); }
    while (!removing) await delay(1);
    assert.strictEqual(settled, false, 'Do not release before independent daemon cleanup.');
    const result = await pending;
    assert.strictEqual(result.success, mode === 'success', mode); assert.strictEqual(result.termination_confirmed, !['unconfirmed', 'cli-unconfirmed'].includes(mode), mode);
    if (result.success) { assert.strictEqual(result.local_job_id, 'unit'); assert.strictEqual(result.response.output.width, 6); assert.strictEqual(result.artifact.mime_type, 'image/png'); assert.strictEqual(result.publication_approved, false); }
    for (const token of ['--pull', 'never', '--read-only', '--network', 'none', '--user', '10001:10001', '--cap-drop', 'ALL', '--gpus', 'device=0', '--memory', '3g', '--memory-swap', '--pids-limit', '--log-driver', 'none', '-c']) assert.ok(createArgs.includes(token), token);
    for (const token of ['--volume', '--mount', '--privileged', '--device', '--env-file']) assert.ok(!createArgs.includes(token));
    assert.strictEqual(createArgs.at(-1), require('../src/upscale-image-worker'));
    assert.ok(!createArgs.includes(payload.source_bytes.toString()));
    if (['unconfirmed', 'cli-unconfirmed'].includes(mode)) { assert.strictEqual(sandbox.availability().quarantined, true); assert.strictEqual((await sandbox.run(payload)).termination_confirmed, false); }
  }
  console.log('Image upscale sandbox contract, transport, isolation, lifecycle and quarantine passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

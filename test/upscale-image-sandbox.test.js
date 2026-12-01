'use strict';
const assert = require('assert');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createUpscaleImageSandbox, validateImageUpscalePayload, parseImageResult, IMAGE_ID, WORKER_SHA256,
  CANDIDATE_IMAGE_ID, CANDIDATE_WORKER_SHA256, PROFILES } = require('../src/upscale-image-sandbox');
const { createStartupImageUpscaleProbe } = require('../src/upscale-image-operator-probe');
const { JobManager } = require('../src/job-manager');
const { png } = require('../scripts/upscale-image-acceptance');
const { validateImagePng, crc32 } = require('../src/upscale-image-integrity');
const zlib = require('zlib');
const { APISR_MODEL, createRestrictedUseAcknowledgement, hasRestrictedUseAcknowledgement, imageModelAdmission } = require('../src/upscale-image-consent');
const { MIGRATABLE_MODELS } = require('../src/upscale-image-models');
const payload = { source_bytes: Buffer.from('source'), source_mime_type: 'image/png', model: 'model-relay:local-upscale:realesrgan-x2plus', scale: 2,
  output_policy: 'retain_native_x2', crop_pixels: { left: 2, top: 1, right: 5, bottom: 6, width: 3, height: 5 },
  target_print: { width: 5, height: 8 }, output_print: { width: 6, height: 10 } };
function resultFrame(settings, data = png(settings.output_print.width, settings.output_print.height), provenanceOverrides = {}) {
  const metadata = { success: true, output: { ...settings.output_print, mime_type: 'image/png', byte_size: data.length, checksum: crypto.createHash('sha256').update(data).digest('hex') },
    provenance: { model_id: settings.model, native_scale: settings.scale, weight_checksum: PROFILES[settings.model].checksum,
      model_class: PROFILES[settings.model].model_class, downsampler: 'none', precision: 'fp16', tile: 128,
      cuda_device: 'synthetic-test-only', ...provenanceOverrides } };
  const header = Buffer.from(JSON.stringify(metadata)), length = Buffer.alloc(4); length.writeUInt32BE(header.length);
  return Buffer.concat([length, header, data]);
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function testOperatorProbe() {
  const jobManager = new JobManager(), started = [], completions = [];
  const privateValue = 'fixture-only-raw-value';
  let preflights = 0;
  let probe, currentModel, queuedGpu, cancelAtStart = false, foreignContainer = false, uncertain = false;
  let diagnosticFixture = false;
  const spawn = (exe, args) => {
    assert.strictEqual(exe, process.execPath);
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const finish = (data, code = 0) => { child.stdout.end(data); child.emit('close', code); };
    child.kill = () => setImmediate(() => finish('', 1));
    const operation = args[3];
    setImmediate(() => {
      if (args[2] === 'image' && operation === 'inspect') finish(CANDIDATE_IMAGE_ID);
      else if (operation === 'ls') {
        const startupInventory = args.includes('name=^/relay-');
        finish(startupInventory && foreignContainer ? 'relay-existing' : '', !startupInventory && uncertain ? 1 : 0);
      } else if (operation === 'create') {
        assert.ok(args.includes(CANDIDATE_IMAGE_ID));
        assert.deepStrictEqual(args.slice(args.indexOf('--cpu-shares'), args.indexOf('--cpu-shares') + 2), ['--cpu-shares', '128']);
        assert.strictEqual(args.at(-1), require('../src/upscale-image-worker'));
        const reservation = [...jobManager.running.values()].find(job => job.resource === 'gpu');
        assert.strictEqual(reservation.type, 'operator-gpu-acceptance');
        assert.strictEqual(jobManager.cancel(reservation.id), false);
        assert.strictEqual(jobManager.cancelOwned(reservation.id, { origin: reservation.origin, ownerHash: '0'.repeat(64) }), false);
        if (!queuedGpu && !cancelAtStart && !uncertain) queuedGpu = jobManager.enqueue({ resource: 'gpu', type: 'next' }, () => {
          assert.strictEqual(started.length, 7, 'The fixture set owns the GPU slot through all seven container launches.');
          return { success: true, termination_confirmed: true };
        });
        finish('1'.repeat(64));
      } else if (operation === 'start') {
        const blocks = [];
        child.stdin.on('data', block => blocks.push(block));
        child.stdin.on('end', () => {
          const frame = Buffer.concat(blocks);
          const offset = frame.readUInt32BE() + 4;
          const settings = JSON.parse(frame.subarray(4, offset));
          assert.ok(settings.crop_pixels.width > 128 && settings.crop_pixels.height > 128);
          assert.ok(frame.subarray(offset, offset + 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')));
          currentModel = settings.model; started.push(settings.model);
          if (cancelAtStart) { completions.push(probe.close()); return; }
          if (diagnosticFixture) {
            if (currentModel.endsWith('swinir-classical-x2')) { finish(privateValue, 1); return; }
            if (currentModel.endsWith('hat-s-classical-x2')) { finish(resultFrame(settings, png(2, 2))); return; }
            if (currentModel.endsWith('hat-s-classical-x4')) {
              finish(resultFrame(settings, undefined, { model_class: privateValue })); return;
            }
          }
          finish(resultFrame(settings));
        });
      } else if (operation === 'inspect') finish(JSON.stringify({ Running: false, Status: 'exited', ExitCode: 0, OOMKilled: false }));
      else if (operation === 'rm') finish('');
      else assert.fail(`unexpected probe command ${operation}`);
    });
    return child;
  };
  const createProbe = (enabled = true) => createStartupImageUpscaleProbe({ jobManager, enabled, dockerExecutable: process.execPath, spawn,
    gpuPreflight: ({ minimumFreeMiB }) => { assert.strictEqual(minimumFreeMiB, 6144); preflights++; return null; } });
  assert.strictEqual(createProbe(false).start(), undefined);
  const blocked = createStartupImageUpscaleProbe({ jobManager, enabled: true, dockerExecutable: 'docker',
    spawn: () => assert.fail('Unexpected Docker invocation') });
  assert.strictEqual((await blocked.start()).outcome, 'configuration_required');
  assert.strictEqual(jobManager.nextId, 1);
  const occupying = jobManager.enqueue({ provider: 'local-upscale' }, () => ({ success: true, termination_confirmed: true }));
  assert.strictEqual((await createProbe().start()).outcome, 'busy');
  await occupying.promise;
  foreignContainer = true;
  assert.strictEqual((await createProbe().start()).code, 'local_upscale_candidate_other_relay_container');
  foreignContainer = false;
  assert.deepStrictEqual(started, []);

  // Isolate operator consent from any real settings present on the test host.
  const localUpscalePath = require.resolve('../src/local-upscale');
  const original = require.cache[localUpscalePath];
  require.cache[localUpscalePath] = { exports: { settings: () => ({ model_records: {
    [APISR_MODEL]: { restricted_use_acknowledgement: createRestrictedUseAcknowledgement(APISR_MODEL, true) },
  } }) } };
  try {
    probe = createProbe();
    const attempt = probe.start();
    assert.strictEqual(probe.start(), attempt);
    const evidence = await attempt;
    assert.strictEqual(evidence.outcome, 'incomplete');
    assert.strictEqual(evidence.publication_approved, false);
    assert.strictEqual(evidence.gpu_scope, 'relay_queue_shared_gpu');
    assert.strictEqual(evidence.host_exclusivity, 'unverified');
    assert.strictEqual(preflights, 7);
    assert.strictEqual(evidence.models.length, 8);
    assert.strictEqual(evidence.models.filter(item => item.cuda_verified && item.integrity_verified).length, 7);
    assert.strictEqual(evidence.models.find(item => item.model.endsWith('drct-classical-x2')).outcome, 'operator_weight_required');
    assert.strictEqual(jobManager.artifactByRequestId(evidence.test, 'https://image-upscale-operator.invalid'), null);
    assert.strictEqual((await queuedGpu.promise).success, true);
    await probe.close();
    diagnosticFixture = true;
    const failed = createProbe();
    const diagnostics = await failed.start();
    assert.strictEqual(diagnostics.outcome, 'failed');
    assert.ok(!JSON.stringify(diagnostics).includes(privateValue));
    for (const [slug, reason, code] of [
      ['swinir-classical-x2', 'worker_failed', 'local_upscale_sandbox_failed'],
      ['hat-s-classical-x2', 'artifact_verification_failed', 'local_upscale_manifest_invalid'],
      ['hat-s-classical-x4', 'provenance_mismatch', undefined],
    ]) {
      const observed = diagnostics.models.find(item => item.model.endsWith(slug));
      assert.strictEqual(observed.outcome, 'failed');
      assert.strictEqual(observed.failure_reason, reason);
      assert.strictEqual(observed.sandbox_code, code);
      assert.strictEqual(observed.termination_confirmed, true);
    }
    await failed.close();
    diagnosticFixture = false;
  } finally {
    if (original) require.cache[localUpscalePath] = original; else delete require.cache[localUpscalePath];
  }
  cancelAtStart = true;
  probe = createProbe();
  assert.strictEqual((await probe.start()).outcome, 'cancelled');
  assert.strictEqual(jobManager.running.size, 0);
  await Promise.all(completions);
  cancelAtStart = false; uncertain = true;
  probe = createProbe();
  assert.strictEqual((await probe.start()).outcome, 'quarantined');
  assert.strictEqual(jobManager.running.size, 1, currentModel);
  await assert.rejects(probe.close(), { code: 'IMAGE_UPSCALE_OPERATOR_GPU_SHUTDOWN_UNCONFIRMED' });
}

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
      assert.strictEqual(await parseImageResult(resultFrame({ ...valid, model: payload.model }), valid), null);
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
  assert.strictEqual(createUpscaleImageSandbox({ enabled: true, dockerExecutable: process.execPath, imageId: CANDIDATE_IMAGE_ID }).availability().execution_configured, false);
  const migration = Object.fromEntries(Object.values(MIGRATABLE_MODELS).map(model => [model, { enabled: true }]));
  const candidate = createUpscaleImageSandbox({ enabled: true, dockerExecutable: process.execPath, imageId: CANDIDATE_IMAGE_ID,
    migrations: migration, spawn: () => { throw new Error('must not start an unselected model'); } });
  assert.strictEqual(candidate.availability().execution_configured, true);
  const other = { ...payload, model: 'model-relay:local-upscale:swinir-classical-x2' };
  assert.strictEqual((await candidate.run(other)).code, 'local_upscale_sandbox_model_unavailable');
  assert.strictEqual(crypto.createHash('sha256').update(require('../src/upscale-image-worker')).digest('hex'), CANDIDATE_WORKER_SHA256);
  for (const receipt of [require('../docs/upscale-image-acceptance.json'), require('../docs/upscale-image-http-acceptance.json')]) {
    assert.strictEqual(receipt.state, 'passed');
    assert.strictEqual(receipt.image_id, IMAGE_ID);
    assert.strictEqual(receipt.worker_sha256, WORKER_SHA256);
  }
  const built = require('../docs/upscale-image-model-build-evidence.json');
  assert.strictEqual(built.image_id, CANDIDATE_IMAGE_ID);
  assert.strictEqual(built.worker_sha256, CANDIDATE_WORKER_SHA256);
  assert.strictEqual(built.cuda_inference_verified, false);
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
    assert.strictEqual(createArgs.at(-1), require('../src/upscale-image-legacy-worker'));
    assert.ok(!createArgs.includes(payload.source_bytes.toString()));
    if (['unconfirmed', 'cli-unconfirmed'].includes(mode)) { assert.strictEqual(sandbox.availability().quarantined, true); assert.strictEqual((await sandbox.run(payload)).termination_confirmed, false); }
  }
  await testOperatorProbe();
  console.log('Image upscale sandbox contract, transport, isolation, lifecycle, quarantine and operator probe passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

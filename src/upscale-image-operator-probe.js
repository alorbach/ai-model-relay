'use strict';

const crypto = require('crypto');
const zlib = require('zlib');
const { JobManager } = require('./job-manager');
const { GPU_SCOPE, relayGpuSlotBusy, checkMediaOperatorGpu } = require('./media-operator-gpu-preflight');
const { crc32 } = require('./upscale-image-integrity');
const { createCandidateImageUpscaleSandbox, CANDIDATE_IMAGE_ID, CANDIDATE_WORKER_SHA256, PROFILES } = require('./upscale-image-sandbox');

const PROBE_ID = 'image-upscale-cuda-models-v1';
const PROBE_ORIGIN = 'https://image-upscale-operator.invalid';
const MINIMUM_FREE_MIB = 6144;
const SANDBOX_CODES = new Set([
  'local_upscale_sandbox_failed', 'local_upscale_contract_invalid', 'local_upscale_manifest_invalid',
  'local_upscale_sandbox_disabled', 'local_upscale_busy', 'local_upscale_cancelled', 'local_upscale_timeout',
  'local_upscale_output_limit', 'local_upscale_diagnostic_limit', 'local_upscale_input_error',
  'local_upscale_stream_error', 'local_upscale_cli_error',
]);
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

function fixturePng() {
  const width = 161, height = 145, stride = width * 3 + 1;
  const header = Buffer.alloc(13), pixels = Buffer.alloc(stride * height);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = y * stride + 1 + x * 3;
      pixels[offset] = (x * 17 + y * 13) % 256;
      pixels[offset + 1] = (x * 7 + y * 23) % 256;
      pixels[offset + 2] = (x * 11 + y * 3) % 256;
    }
  }
  function chunk(name, body) {
    const type = Buffer.from(name), size = Buffer.alloc(4), checksum = Buffer.alloc(4);
    size.writeUInt32BE(body.length);
    checksum.writeUInt32BE(crc32(Buffer.concat([type, body])));
    return Buffer.concat([size, type, body, checksum]);
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

function fixturePayload(profile, bytes) {
  const { scale } = profile;
  // Both crop dimensions cross the 128-pixel tile boundary.
  return { model: profile.id, scale, source_bytes: bytes, source_mime_type: 'image/png',
    crop_pixels: { left: 3, top: 2, right: 158, bottom: 141, width: 155, height: 139 },
    target_print: { width: 300, height: 270 }, output_print: { width: 155 * scale, height: 139 * scale },
    output_policy: `retain_native_x${scale}` };
}

function artifactFailure(result, payload, profile) {
  if (result?.success !== true) return result?.code === 'local_upscale_manifest_invalid' ? 'artifact_verification_failed' : 'worker_failed';
  const output = result?.response?.output, provenance = result?.response?.provenance;
  const bytes = result?.artifact?.bytes;
  if (result.sandboxed !== true || result.publication_approved !== false || provenance?.weight_checksum !== profile.checksum ||
    provenance.model_id !== profile.id || provenance.model_class !== profile.model_class ||
    provenance.native_scale !== profile.scale || !provenance.cuda_device) return 'provenance_mismatch';
  if (result.artifact?.mime_type !== 'image/png' || !Buffer.isBuffer(bytes) ||
    output?.width !== payload.output_print.width || output.height !== payload.output_print.height ||
    output.checksum !== digest(bytes)) return 'artifact_verification_failed';
  return null;
}

// Local application wiring only. This coordinator accepts no request payload,
// image selection, checkpoint, source path or evidence submission.
function createStartupImageUpscaleProbe({ jobManager, enabled = false, dockerExecutable, report,
  gpuPreflight = checkMediaOperatorGpu, spawn } = {}) {
  if (!(jobManager instanceof JobManager)) throw new TypeError('The shared JobManager is required.');
  const sandbox = createCandidateImageUpscaleSandbox({ enabled, dockerExecutable, timeoutMs: 120000, spawn });
  const owner = { origin: PROBE_ORIGIN, ownerHash: crypto.randomBytes(32).toString('hex') };
  const base = { test: PROBE_ID, image_id: CANDIDATE_IMAGE_ID, worker_sha256: CANDIDATE_WORKER_SHA256,
    publication_approved: false, ...GPU_SCOPE };
  let status = Object.freeze({ ...base, outcome: enabled ? 'waiting_for_startup' : 'disabled', termination_confirmed: null });
  let attempt, handle, began = false, closing = false;
  const results = [];

  function record(outcome, terminated, code) {
    status = Object.freeze({ ...base, outcome, termination_confirmed: terminated,
      models: Object.freeze([...results]), ...(code ? { code } : {}) });
    try { report?.(status); } catch { /* The reservation does not depend on logging. */ }
    return status;
  }

  async function run(session) {
    status = Object.freeze({ ...base, outcome: 'running', termination_confirmed: null });
    const preflight = await sandbox.inspectCandidate(session);
    if (!preflight.success) return preflight;
    const bytes = fixturePng();
    for (const profile of Object.values(PROFILES)) {
      if (session.signal.aborted) return { success: false, termination_confirmed: true, category: 'cancelled' };
      if (!profile.checksum) {
        results.push(Object.freeze({ model: profile.id, outcome: 'operator_weight_required' }));
        continue;
      }
      const payload = fixturePayload(profile, bytes);
      const gpu = await gpuPreflight({ signal: session.signal, dockerExecutable, minimumFreeMiB: MINIMUM_FREE_MIB });
      if (gpu) {
        results.push(Object.freeze({ model: profile.id,
          outcome: gpu.termination_confirmed !== true ? 'quarantined' : gpu.category === 'cancelled' ? 'cancelled' : 'preflight_failed',
          termination_confirmed: gpu.termination_confirmed === true, ...(gpu.code ? { code: gpu.code } : {}) }));
        return gpu;
      }
      if (session.signal.aborted) return { success: false, termination_confirmed: true, category: 'cancelled' };
      const result = await sandbox.run(payload, session);
      if (result?.termination_confirmed !== true) {
        results.push(Object.freeze({ model: profile.id, outcome: 'quarantined', termination_confirmed: false }));
        return { success: false, termination_confirmed: false };
      }
      if (session.signal.aborted) return { success: false, termination_confirmed: true, category: 'cancelled' };
      const failureReason = artifactFailure(result, payload, profile);
      const passed = failureReason === null;
      const acknowledgementRequired = result.code === 'local_upscale_restriction_acknowledgement_required';
      results.push(Object.freeze({
        model: profile.id,
        outcome: passed ? 'passed' : acknowledgementRequired ? 'acknowledgement_required' : 'failed',
        termination_confirmed: true,
        cuda_verified: passed,
        integrity_verified: passed,
        ...(passed ? { weight_sha256: profile.checksum, output_sha256: result.response.output.checksum } : {}),
        ...(!passed && !acknowledgementRequired ? { failure_reason: failureReason } : {}),
        ...(!passed && SANDBOX_CODES.has(result.code) ? { sandbox_code: result.code } : {}),
      }));
      session.setProgress(results.length * 100 / Object.keys(PROFILES).length);
    }
    return { success: results.every(model => model.outcome === 'passed'), termination_confirmed: true };
  }

  function start() {
    if (began || closing || !enabled) return attempt;
    began = true;
    if (!sandbox.availability().execution_configured) return (attempt = Promise.resolve(record('configuration_required', true)));
    if (relayGpuSlotBusy(jobManager)) {
      return (attempt = Promise.resolve(record('busy', true)));
    }
    status = Object.freeze({ ...base, outcome: 'queued', termination_confirmed: null });
    handle = jobManager.enqueue({ ...owner, type: 'operator-gpu-acceptance', provider: 'operator-gpu-acceptance',
      model: PROBE_ID, resource: 'gpu', requestId: PROBE_ID }, run);
    if (closing) jobManager.cancelOwned(handle.id, owner);
    attempt = handle.promise.then(result => {
      if (result?.termination_confirmed !== true) return record('quarantined', false);
      if (result.category === 'cancelled') return record('cancelled', true);
      if (result.code) return record('preflight_failed', true, result.code);
      if (result.success) return record('passed', true);
      return record(results.some(model => model.outcome === 'failed') ? 'failed' : 'incomplete', true);
    }, () => record('quarantined', false));
    return attempt;
  }

  async function close() {
    closing = true;
    if (handle) jobManager.cancelOwned(handle.id, owner);
    const evidence = await attempt;
    if (evidence?.termination_confirmed === false) {
      throw Object.assign(new Error('Image upscale hardware probe termination is unconfirmed.'), {
        code: 'IMAGE_UPSCALE_OPERATOR_GPU_SHUTDOWN_UNCONFIRMED', termination_confirmed: false,
      });
    }
  }

  return { start, close, status: () => status };
}

module.exports = { createStartupImageUpscaleProbe };

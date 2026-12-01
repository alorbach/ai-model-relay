'use strict';

const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const WORKER = require('./upscale-image-legacy-worker');
const CANDIDATE_WORKER = require('./upscale-image-worker');
const { CANCELLATION_WORKER, CANCELLATION_WORKER_SHA256, matchesCancellationFixture, observeCancellationInference } = require('./upscale-image-cancellation');
const { validateImagePng } = require('./upscale-image-integrity');
const { PROFILES, MIGRATABLE_MODELS } = require('./upscale-image-models');
const { APISR_MODEL, createRestrictedUseAcknowledgement, hasRestrictedUseAcknowledgement, savedRestrictedUseAcknowledgement } = require('./upscale-image-consent');
const { OPERATOR_MEDIA_CPU_ARGS } = require('./media-operator-probe-config');
const IMAGE_ID = 'sha256:a38632ca301d717677eecff746d5b07a026a50857e580831b91552d95d37456d';
const WORKER_SHA256 = '88ab0eef3fb1dfd938ff49d96f26089411a3541ad39dcc0460195ca0f97afa9b';
const CANDIDATE_IMAGE_ID = 'sha256:6fce9fe891af75b93a5db4eef8cb92f23901b0fd7814ed5abdb5b7b8d489b073';
const CANDIDATE_WORKER_SHA256 = '0f3bac470524c3fd8222f7aa12f31430d63f606d34f509c575256228fc30c1c2';
const LEGACY_RUNTIME = Object.freeze({ imageId: IMAGE_ID, worker: WORKER, workerSha256: WORKER_SHA256 });
const CANDIDATE_RUNTIME = Object.freeze({ imageId: CANDIDATE_IMAGE_ID, worker: CANDIDATE_WORKER, workerSha256: CANDIDATE_WORKER_SHA256 });
const CANCELLATION_RUNTIME = Object.freeze({ imageId: CANDIDATE_IMAGE_ID, worker: CANCELLATION_WORKER, workerSha256: CANCELLATION_WORKER_SHA256 });
const LIMITS = Object.freeze({ input_bytes: 64 * 1024 ** 2, output_bytes: 256 * 1024 ** 2,
  source_pixels: 24 * 1024 ** 2, source_dimension: 8192, output_pixels: 64 * 1024 ** 2,
  output_dimension: 16384, tile: 128, precision: 'fp16' });
const MODELS = Object.freeze({ 2: 'model-relay:local-upscale:realesrgan-x2plus', 4: 'model-relay:local-upscale:realesrgan-x4plus' });
const WEIGHTS = Object.freeze({ 2: '49fafd45f8fd7aa8d31ab2a22d14d91b536c34494a5cfe31eb5d89c2fa266abb', 4: '4fa0d38905f75ac06eb49a7951b426670021be3018265fd191d2125df9d682f1' });
const failure = (code, confirmed = true) => ({ success: false, category: 'configuration', code, termination_confirmed: confirmed });

// The fixed worker emits only an exception class on failure. Operator-only
// diagnostics may retain one bounded, allowlisted category, never raw stderr.
function failureClassObserver() {
  const classes = Object.freeze({ ValueError: 'value_error', RuntimeError: 'runtime_error',
    OutOfMemoryError: 'out_of_memory_error', MemoryError: 'memory_error', ImportError: 'import_error',
    ModuleNotFoundError: 'module_not_found_error', OSError: 'os_error', AssertionError: 'assertion_error',
    TypeError: 'type_error' });
  let line = '', dropping = false, category, frames = 0;
  return {
    write(chunk) {
      for (const byte of chunk) {
        if (byte === 10) {
          if (!dropping && line) {
            try {
              const value = JSON.parse(line);
              if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 2 &&
                  value.state === 'failed_closed' && typeof value.error_class === 'string') {
                frames++; category = Object.hasOwn(classes, value.error_class) ? classes[value.error_class] : 'other';
              }
            } catch { /* Other diagnostic output is intentionally discarded. */ }
          }
          line = ''; dropping = false;
        } else if (!dropping) {
          if (line.length >= 1024) { line = ''; dropping = true; }
          else line += String.fromCharCode(byte);
        }
      }
    },
    result() { return frames === 1 ? category : frames > 1 ? 'ambiguous' : undefined; },
  };
}

function validateImageUpscalePayload(payload) {
  if (!payload || typeof payload !== 'object' || !Buffer.isBuffer(payload.source_bytes) || !payload.source_bytes.length || payload.source_bytes.length > LIMITS.input_bytes) return null;
  const scale = Number(payload.scale);
  const profile = PROFILES[payload.model];
  if (!profile || !profile.checksum || scale !== profile.scale || payload.output_policy !== `retain_native_x${scale}` || !['image/png', 'image/jpeg', 'image/webp'].includes(payload.source_mime_type)) return null;
  const copy = (value, keys, max, allowZero = false) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const result = {};
    for (const key of keys) {
      if (!['number', 'string'].includes(typeof value[key]) || value[key] === '') return null;
      const number = Number(value[key]);
      if (!Number.isSafeInteger(number) || number < (allowZero ? 0 : 1) || number > max) return null;
      result[key] = number;
    }
    return result;
  };
  const crop = copy(payload.crop_pixels, ['left', 'top', 'right', 'bottom', 'width', 'height'], LIMITS.source_dimension, true);
  const target = copy(payload.target_print, ['width', 'height'], LIMITS.output_dimension);
  const output = copy(payload.output_print, ['width', 'height'], LIMITS.output_dimension);
  if (!crop || !target || !output || crop.right <= crop.left || crop.bottom <= crop.top || crop.width !== crop.right - crop.left || crop.height !== crop.bottom - crop.top || output.width !== crop.width * scale || output.height !== crop.height * scale || output.width < target.width || output.height < target.height || output.width * output.height > LIMITS.output_pixels) return null;
  return { model: profile.id, scale, source_mime_type: payload.source_mime_type, source_bytes: payload.source_bytes.length,
    crop_pixels: crop, target_print: target, output_print: output, output_policy: payload.output_policy };
}

async function parseImageResult(bytes, settings, signal) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4) return null;
  const size = bytes.readUInt32BE();
  if (!size || size > 8192 || bytes.length <= size + 4) return null;
  let metadata;
  try { metadata = JSON.parse(bytes.subarray(4, size + 4).toString('utf8')); } catch { return null; }
  const data = bytes.subarray(size + 4), output = metadata?.output, provenance = metadata?.provenance;
  // Decoder work occurs in the sandbox. Check transport, PNG header, expected
  // dimensions and provenance here before making the bytes available to callers.
  if (data.length < 33 || data.length > LIMITS.output_bytes || !data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) || data.readUInt32BE(8) !== 13 || data.toString('ascii', 12, 16) !== 'IHDR' || data.readUInt32BE(16) !== settings.output_print.width || data.readUInt32BE(20) !== settings.output_print.height || data[24] !== 8 || data[25] !== 2 || !metadata.success || output?.width !== settings.output_print.width || output?.height !== settings.output_print.height || output?.byte_size !== data.length || output?.mime_type !== 'image/png' || output?.checksum !== crypto.createHash('sha256').update(data).digest('hex') || provenance?.model_id !== settings.model || provenance?.native_scale !== settings.scale || provenance?.weight_checksum !== PROFILES[settings.model]?.checksum || provenance?.downsampler !== 'none' || provenance?.precision !== 'fp16' || provenance?.tile !== 128 || typeof provenance?.cuda_device !== 'string' || !provenance.cuda_device) return null;
  if (!await validateImagePng(data, settings.output_print, signal)) return null;
  return { output: { width: output.width, height: output.height, mime_type: 'image/png', byte_size: data.length, checksum: output.checksum }, provenance, data };
}

function createSandbox(options, runtime, allowedModels = null, operatorTestAcknowledgement = null) {
  const executable = options.dockerExecutable || '', image = options.imageId || '';
  const platform = options.platform || process.platform, spawnProcess = options.spawn || spawn;
  const arch = options.arch || process.arch;
  const timeoutMs = options.timeoutMs ?? 1800000, stopGraceMs = options.stopGraceMs ?? 1000;
  const isCandidate = runtime !== LEGACY_RUNTIME;
  const isCancellationProbe = runtime === CANCELLATION_RUNTIME;
  const workerVerified = crypto.createHash('sha256').update(runtime.worker).digest('hex') === runtime.workerSha256;
  let occupied = false, quarantined = false;
  const configured = () => workerVerified && options.enabled === true && arch === 'x64' && ['linux', 'win32'].includes(platform) && typeof executable === 'string' && path.isAbsolute(executable) && image === runtime.imageId && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 1800000 && Number.isSafeInteger(stopGraceMs) && stopGraceMs > 0 && stopGraceMs <= 5000;
  function cli(args, { input, signal, duration = 10000, maxBytes = 65536, onDiagnostic, onOutput, onClosed } = {}) {
    return new Promise(resolve => {
      let child, timer, stopTimer, closed = false, done = false, reason = '', count = 0, errors = 0;
      let cancellationSignalAccepted = false;
      const chunks = [];
      let feed = Promise.resolve(), draining = Promise.resolve();
      const settle = (code, confirmed) => {
        if (done) return; done = true; clearTimeout(timer); clearTimeout(stopTimer); signal?.removeEventListener('abort', abort);
        if (!confirmed) quarantined = true;
        resolve({ ok: code === 0 && !reason && confirmed, reason, stdout: reason ? Buffer.alloc(0) : Buffer.concat(chunks),
          termination_confirmed: confirmed, cancellationSignalAccepted });
      };
      const stop = why => {
        if (done) return; reason ||= why;
        if (!stopTimer) stopTimer = setTimeout(() => settle(-1, !child || closed), stopGraceMs);
        // Node signals the local CLI process. Container absence is verified separately.
        try { if (child?.kill('SIGKILL') === true && why === 'cancelled') cancellationSignalAccepted = true; } catch {}
        child?.stdin?.destroy(); child?.stdout?.destroy(); input?.destroy();
        if (!child) settle(-1, true);
      };
      const abort = () => stop('cancelled');
      try {
        child = spawnProcess(executable, ['--host', platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock', ...args], { shell: false, windowsHide: true, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', ...(platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) }, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
        draining = new Promise(resolveDrain => {
          child.stdout.on('data', chunk => { count += chunk.length; onOutput?.(); if (count > maxBytes) stop('output_limit'); else chunks.push(Buffer.from(chunk)); });
          child.stdout.once('end', resolveDrain); child.stdout.once('close', resolveDrain);
          child.stdout.once('error', () => { stop('stream_error'); resolveDrain(); });
        });
        if (input) feed = pipeline(input, child.stdin).catch(() => stop('input_error'));
        child.stderr.on('data', chunk => {
          errors += chunk.length;
          if (errors > 1024 * 1024) stop('diagnostic_limit');
          else if (!reason || reason === 'cancelled') onDiagnostic?.(chunk);
        });
        child.stderr.on('error', () => stop('stream_error'));
        child.once('error', () => stop('cli_error'));
        child.once('close', code => { closed = true; onClosed?.(); Promise.all([feed, draining]).then(() => settle(code, true)); });
        timer = setTimeout(() => stop('timeout'), duration);
        signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
      } catch { stop('cli_error'); }
    });
  }
  async function remove(name) {
    await cli(['container', 'rm', '--force', name]);
    const inventory = await cli(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}']);
    return inventory.ok && !inventory.stdout.toString().trim();
  }
  return {
    availability() { return { enabled: options.enabled === true, operational: false, connected: false,
      execution_configured: configured() && !quarantined, quarantined, image_id: runtime.imageId, worker_sha256: runtime.workerSha256,
      cuda_only: true, cpu_fallback: false, gpu_memory_isolated: false, user_configured_host_mounts: false,
      network: 'none_with_loopback', scales: [2, 4], models: { ...MODELS }, model_profiles: Object.values(PROFILES).map(profile => ({
        model: profile.id, native_scale: profile.scale, image_verified: profile.image_verified,
        blocked_reason: !profile.image_verified && profile.checksum ? 'sandbox_cuda_acceptance_required' : profile.blocked_reason,
        candidate_provisioned: !!profile.checksum, academic_only: profile.academic_only,
      })), limits: { ...LIMITS } }; },
    async inspectCandidate(session) {
      if (!isCandidate || !configured()) return failure('local_upscale_sandbox_disabled');
      const { signal } = session;
      const inspected = await cli(['image', 'inspect', image, '--format', '{{.Id}}'], { signal });
      if (!inspected.termination_confirmed) return failure('local_upscale_termination_unconfirmed', false);
      if (!inspected.ok || inspected.stdout.toString().trim() !== image) return failure('local_upscale_candidate_image_unavailable');
      // Avoid overlapping a running Relay worker before checking individual
      // model launches in the local operator probe.
      const running = await cli(['container', 'ls', '--filter', 'name=^/relay-', '--format', '{{.Names}}'], { signal });
      if (!running.termination_confirmed) return failure('local_upscale_termination_unconfirmed', false);
      if (!running.ok) return failure('local_upscale_candidate_inventory_unavailable');
      if (running.stdout.toString().trim()) return failure('local_upscale_candidate_other_relay_container');
      return { success: true, termination_confirmed: true };
    },
    async run(payload, session = {}, { onInferencePhase } = {}) {
      const settings = validateImageUpscalePayload(payload);
      if (!settings) return failure('local_upscale_contract_invalid');
      if (allowedModels && !allowedModels.has(settings.model)) return failure('local_upscale_sandbox_model_unavailable');
      if (isCancellationProbe && !matchesCancellationFixture(settings, payload.source_bytes)) return failure('local_upscale_cancellation_fixture_invalid');
      if (!isCandidate && !PROFILES[settings.model].image_verified) return failure('local_upscale_sandbox_model_unavailable');
      if (PROFILES[settings.model].academic_only && !hasRestrictedUseAcknowledgement(settings.model,
        operatorTestAcknowledgement || savedRestrictedUseAcknowledgement(settings.model))) return failure('local_upscale_restriction_acknowledgement_required');
      if (!configured() || quarantined) return failure(quarantined ? 'local_upscale_termination_unconfirmed' : 'local_upscale_sandbox_disabled', !quarantined);
      if (occupied || session.signal?.aborted) return failure(occupied ? 'local_upscale_busy' : 'local_upscale_cancelled');
      occupied = true;
      const name = `relay-upscale-image-${crypto.randomUUID()}`, lifetime = new AbortController();
      let expired = false, attempted = false, result = failure('local_upscale_sandbox_failed');
      const abort = () => lifetime.abort();
      session.signal?.addEventListener('abort', abort, { once: true }); if (session.signal?.aborted) abort();
      const timer = setTimeout(() => { expired = true; abort(); }, timeoutMs);
      const header = Buffer.from(JSON.stringify(settings)), prefix = Buffer.alloc(4); prefix.writeUInt32BE(header.length);
      const input = Readable.from([prefix, header, payload.source_bytes], { objectMode: false });
      const phase = isCancellationProbe && onInferencePhase;
      const failureClass = isCandidate && !isCancellationProbe && options.operatorFailureDiagnostics === true ? failureClassObserver() : null;
      let forwardObserved = false, inferenceEnded = false, attachCliSignalRequestAccepted = false;
      const endInference = () => { inferenceEnded = true; phase('inference_ended'); };
      const diagnosticOptions = phase ? { onDiagnostic: observeCancellationInference(value => {
        if (value === 'inference_ended') endInference();
        else if (!inferenceEnded) { forwardObserved = true; phase(value); }
      }), onOutput: endInference, onClosed: () => phase('worker_closed') } :
        failureClass ? { onDiagnostic: chunk => failureClass.write(chunk) } : {};
      try {
        attempted = true;
        const cpuShares = isCandidate ? OPERATOR_MEDIA_CPU_ARGS : [];
        const created = await cli(['container', 'create', '--interactive', '--name', name, '--pull', 'never', '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--gpus', 'device=0', '--cpus', '2', ...cpuShares, '--memory', '3g', '--memory-swap', '3g', '--pids-limit', '64', '--ulimit', 'core=0', '--ulimit', `fsize=${LIMITS.output_bytes}:${LIMITS.output_bytes}`, '--stop-timeout', '1', '--log-driver', 'none', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=512m,mode=1777', '--env', 'NVIDIA_DRIVER_CAPABILITIES=compute,utility', '--env', 'RELAY_UPSCALE_PROTOTYPE=offline-container-experiment', '--env', 'OMP_NUM_THREADS=2', '--env', 'OPENBLAS_NUM_THREADS=1', '--entrypoint', '/usr/local/bin/python', image, '-c', runtime.worker], { signal: lifetime.signal });
        if (!created.ok || !/^[a-f0-9]{64}\s*$/.test(created.stdout.toString()) || lifetime.signal.aborted) throw new Error('create_failed');
        const execution = await cli(['container', 'start', '--attach', '--interactive', name], { input, signal: lifetime.signal, duration: timeoutMs, maxBytes: LIMITS.output_bytes + 8196, ...diagnosticOptions });
        attachCliSignalRequestAccepted = execution.reason === 'cancelled' && execution.cancellationSignalAccepted;
        if (!execution.ok) {
          result = failure(`local_upscale_${execution.reason || 'sandbox_failed'}`);
          const category = failureClass?.result();
          if (category) result.operator_failure_class = category;
        }
        else {
          const parsed = await parseImageResult(execution.stdout, settings, lifetime.signal);
          if (!parsed) result = failure('local_upscale_manifest_invalid');
          else {
            const inspected = await cli(['container', 'inspect', '--format', '{{json .State}}', name], { signal: lifetime.signal });
            let state; try { state = JSON.parse(inspected.stdout.toString()); } catch {}
            if (inspected.ok && state?.Running === false && state.Status === 'exited' && state.ExitCode === 0 && state.OOMKilled === false) result = { success: true,
              response: { output: parsed.output, provenance: parsed.provenance, model: settings.model, local_unmetered: true },
              artifact: { mime_type: 'image/png', bytes: parsed.data }, local_job_id: session.jobId,
              termination_confirmed: true, sandboxed: true, publication_approved: false };
          }
        }
      } catch { result = failure('local_upscale_sandbox_failed'); }
      finally {
        if (phase) phase('worker_closed');
        clearTimeout(timer); session.signal?.removeEventListener('abort', abort); input.destroy();
        if (expired || session.signal?.aborted) result = failure(expired ? 'local_upscale_timeout' : 'local_upscale_cancelled');
        if (isCancellationProbe && !expired && session.signal?.aborted) {
          result.category = 'cancelled';
          result.attach_cli_signal_request_accepted = forwardObserved && !inferenceEnded && attachCliSignalRequestAccepted;
        }
        const removed = !attempted || await remove(name);
        if (!removed || quarantined) { quarantined = true; result = failure('local_upscale_termination_unconfirmed', false); }
        occupied = quarantined;
      }
      return result;
    },
  };
}

function createUpscaleImageSandbox(options = {}) {
  const allowed = Object.values(MIGRATABLE_MODELS).filter(model => options.migrations?.[model]?.enabled === true);
  if (allowed.length) return createSandbox(options, CANDIDATE_RUNTIME, new Set(allowed));
  return createSandbox(options, LEGACY_RUNTIME);
}

// Operator probes and the pairing-scoped test route use the candidate image.
// Serving routes use createUpscaleImageSandbox with the reviewed pin.
function createCandidateImageUpscaleSandbox(options = {}) {
  const testAcknowledgement = options.operatorRestrictedTestAccepted === true
    ? createRestrictedUseAcknowledgement(APISR_MODEL, true) : null;
  return createSandbox({ ...options, imageId: CANDIDATE_IMAGE_ID }, CANDIDATE_RUNTIME, null, testAcknowledgement);
}

function createCandidateImageUpscaleCancellationSandbox(options = {}) {
  return createSandbox({ ...options, imageId: CANDIDATE_IMAGE_ID }, CANCELLATION_RUNTIME);
}

module.exports = { createUpscaleImageSandbox, createCandidateImageUpscaleSandbox, createCandidateImageUpscaleCancellationSandbox, validateImageUpscalePayload, parseImageResult,
  IMAGE_ID, WORKER_SHA256, CANDIDATE_IMAGE_ID, CANDIDATE_WORKER_SHA256, MODELS, PROFILES, WEIGHTS, LIMITS };

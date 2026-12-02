'use strict';

// Docker-only worker. Upload and artifact capabilities are owned by the caller.
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { VIDEO_BARRIER_CASES, VIDEO_BARRIER_WORKER, VIDEO_BARRIER_TIMEOUT_MS, VIDEO_BARRIER_MARKER,
  VIDEO_OOM_CASE, VIDEO_OOM_SPEC, VIDEO_OOM_WORKER, VIDEO_OOM_MARKER, VIDEO_OOM_EXIT_CODE,
  observeVideoMarker } = require('./upscale-video-operator-acceptance');
const EXPERIMENT_IMAGE = 'sha256:cbb9b88f23033f05a8160db466a79841983095bad98468ba4dbab9eabb06a330';
const VERIFY_SCRIPT = require('./upscale-video-verifier');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const MAX_INPUT_BYTES = 32 * 1024 ** 2;
const MAX_OUTPUT_BYTES = 128 * 1024 ** 2;
const WORKER_DEADLINE = Symbol('upscale_deadline');
const failed = (code, confirmed = true) => ({ success: false, code, termination_confirmed: confirmed });
function validateUpscalePayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['upload_id', 'source_mime_type', 'scale', 'model'].includes(key)) ||
      typeof value.upload_id !== 'string' || !UUID.test(value.upload_id) || value.source_mime_type !== 'video/x-matroska') return null;
  const { validateUpscaleSettings } = require('./upscale-sandbox');
  const settings = validateUpscaleSettings({ scale: value.scale, ...(value.model === undefined ? {} : { model: value.model }) });
  return settings ? { upload_id: value.upload_id, source_mime_type: value.source_mime_type, ...settings } : null;
}
function createUpscaleVideoSandbox(options = {}) {
  const executable = options.dockerExecutable || '', image = options.imageId || '';
  const platform = options.platform || process.platform, spawnProcess = options.spawn || spawn;
  const timeoutMs = options.timeoutMs ?? 240000;
  const stopGraceMs = options.stopGraceMs ?? 1000;
  let occupied = false, quarantined = false;
  const configured = () => ['linux', 'win32'].includes(platform) && options.enabled === true && typeof executable === 'string' && path.isAbsolute(executable) && image === EXPERIMENT_IMAGE && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 1800000 && Number.isSafeInteger(stopGraceMs) && stopGraceMs > 0 && stopGraceMs <= 5000;
  function deadline(parent) {
    const controller = new AbortController(); let expired = false;
    const abort = () => controller.abort();
    parent?.addEventListener('abort', abort, { once: true }); if (parent?.aborted) abort();
    const timer = setTimeout(() => { expired = true; controller.abort(WORKER_DEADLINE); }, timeoutMs);
    return { signal: controller.signal, get expired() { return expired; }, close() { clearTimeout(timer); parent?.removeEventListener('abort', abort); } };
  }
  function cli(args, { input, output, signal, duration = 10000, maxInputBytes = MAX_INPUT_BYTES, barrier, onStderr } = {}) {
    return new Promise(resolve => {
      let child, timer, stopTimer, closed = false, done = false, awaiting = false, reason = '', bytes = 0, errors = 0, parts = [], transfer = Promise.resolve(), feed = Promise.resolve();
      let barrierTimer, barrierActive = false, barrierStop, exited = false;
      const leaveBarrier = () => {
        clearTimeout(barrierTimer);
        if (barrierActive) {
          barrierActive = false;
          barrier.onPhase(false);
        }
      };
      const observeStderr = onStderr || (barrier && observeVideoMarker(VIDEO_BARRIER_MARKER, barrier.nonce, () => {
        if (reason || exited || closed || done) return;
        barrierActive = true;
        if (barrier.testCase === 'timeout-running') barrierTimer = setTimeout(() => stop('barrier_timeout'), VIDEO_BARRIER_TIMEOUT_MS);
        barrier.onPhase(true);
      }));
      const settle = (code, confirmed) => {
        if (done) return; done = true; clearTimeout(timer); clearTimeout(stopTimer); signal?.removeEventListener('abort', abort);
        leaveBarrier();
        if (!confirmed) quarantined = true;
        resolve({ ok: code === 0 && !reason && confirmed, code, reason, stdout: Buffer.concat(parts), bytes, termination_confirmed: confirmed, started: Boolean(child), barrierStop });
      };
      const finish = code => {
        if (done || awaiting) return; awaiting = true;
        if (reason) { child?.stdout.destroy(); child?.stdin?.destroy(); input?.destroy?.(); }
        Promise.all([transfer, feed]).catch(() => { reason ||= 'stream_error'; }).then(() => settle(code, true));
      };
      const stop = why => {
        if (done) return;
        const stoppingAtBarrier = barrierActive && !reason && !exited && !closed && ['cancelled', 'barrier_timeout'].includes(why);
        reason ||= why;
        leaveBarrier();
        // A successful kill() request is not exit evidence. Bound the wait for
        // close and quarantine even if a separate daemon removal succeeds.
        if (!stopTimer) stopTimer = setTimeout(() => settle(-1, !child || closed), stopGraceMs);
        try {
          if (child?.kill('SIGKILL') && stoppingAtBarrier) barrierStop = why;
        } catch {}
        child?.stdout.destroy(); child?.stdin?.destroy(); input?.destroy?.(); output?.destroy?.();
        if (!child) settle(-1, true);
      };
      const abort = () => stop(signal?.reason === WORKER_DEADLINE ? 'timeout' : 'cancelled');
      try {
        child = spawnProcess(executable, ['--host', platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock', ...args], { shell: false, windowsHide: true, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', ...(platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) }, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
        if (input) {
          const bound = new Transform({ transform(chunk, enc, cb) { this.total = (this.total || 0) + chunk.length; cb(this.total > maxInputBytes ? new Error('input_limit') : null, chunk); } });
          feed = pipeline(input, bound, child.stdin).catch(() => stop('input_error'));
        }
        if (output) {
          const outputLimit = barrier || onStderr ? 0 : MAX_OUTPUT_BYTES;
          const bound = new Transform({ transform(chunk, enc, cb) { bytes += chunk.length; cb(bytes > outputLimit ? new Error('output_limit') : null, chunk); } });
          transfer = pipeline(child.stdout, bound, output, { end: false }).catch(() => stop(bytes > outputLimit ? 'output_limit' : 'stream_error'));
        } else child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > 65536) stop('output_limit'); else parts.push(Buffer.from(chunk)); });
        child.stderr.on('data', chunk => {
          errors += chunk.length;
          if (errors > 1024 * 1024) stop('output_limit');
          else observeStderr?.(chunk);
        });
        child.once('exit', () => { exited = true; leaveBarrier(); });
        child.once('error', () => stop('cli_error')); child.once('close', code => { closed = true; leaveBarrier(); finish(code); });
        if (done) return;
        timer = setTimeout(() => stop('timeout'), duration);
        signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
      } catch { stop('cli_error'); }
    });
  }
  async function create(args) {
    // Let the daemon finish creating the named object before cancellation
    // cleanup. Terminating the client does not roll back an in-flight create.
    const result = await cli(args, { duration: Math.min(timeoutMs, 10000) });
    // A normal CLI exit, including a nonzero status, leaves cleanup to rm and
    // the independent inventory check. An interrupted create can finish on the
    // daemon after both cleanup calls have returned.
    if (result.started && (result.reason || !Number.isInteger(result.code))) quarantined = true;
    return result.ok && /^[a-f0-9]{64}\s*$/.test(result.stdout.toString());
  }
  async function remove(name) {
    await cli(['container', 'rm', '--force', name]);
    // A successful rm response is not independent absence evidence.
    const inventory = await cli(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}']);
    return inventory.ok && inventory.stdout.toString().trim() === '';
  }
  async function exitedWith(name, signal, exitCode) {
    const inspected = await cli(['container', 'inspect', '--format', '{{json .State}}', name], { signal });
    let state; try { state = JSON.parse(inspected.stdout.toString()); } catch {}
    return inspected.ok && state?.Running === false && state.Status === 'exited' && state.ExitCode === exitCode && state.OOMKilled === false;
  }
  return {
    availability() { return { operational: false, execution_configured: configured() && !quarantined, content_verification_available: configured() && !quarantined, real_container_validated: false, quarantined, user_configured_host_mounts: false, nvidia_driver_injection: true, network: 'none_with_loopback', gpu_memory_isolated: false, max_input_bytes: MAX_INPUT_BYTES, max_output_bytes: MAX_OUTPUT_BYTES }; },
    async verifyVideo(payload, source, input, signal, sourceBytes) {
      const settings = validateUpscalePayload(payload);
      if (!settings || !source?.[Symbol.asyncIterator] || !Number.isSafeInteger(sourceBytes) || sourceBytes < 1 || sourceBytes > MAX_INPUT_BYTES || !input?.[Symbol.asyncIterator]) { input?.destroy?.(); source?.destroy?.(); return failed('upscale_verification_payload_invalid'); }
      if (!configured() || quarantined || occupied || signal?.aborted) { input.destroy?.(); source?.destroy?.(); return failed(quarantined ? 'upscale_termination_unconfirmed' : 'upscale_verification_unavailable', !quarantined); }
      occupied = true;
      const name = `relay-upscale-verify-${crypto.randomUUID()}`;
      const lifetime = deadline(signal);
      let attempted = false, result = failed('upscale_video_invalid');
      const { Readable } = require('stream');
      const framed = Readable.from((async function* () {
        const header = Buffer.alloc(4); header.writeUInt32BE(sourceBytes); yield header;
        let count = 0;
        for await (const chunk of source) { count += chunk.length; if (count > sourceBytes) throw new Error('source_limit'); yield chunk; }
        if (count !== sourceBytes) throw new Error('source_incomplete');
        yield* input;
      })(), { objectMode: false });
      framed.on('error', () => {});
      try {
        attempted = true;
        const created = await create(['container', 'create', '--interactive', '--name', name, '--pull', 'never', '--runtime', 'runc', '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--cpus', '2', '--memory', '3g', '--memory-swap', '3g', '--pids-limit', '64', '--ulimit', 'core=0', '--ulimit', `fsize=${MAX_OUTPUT_BYTES}:${MAX_OUTPUT_BYTES}`, '--log-driver', 'none', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=512m,mode=1777', '--env', 'NVIDIA_VISIBLE_DEVICES=void', '--entrypoint', '/usr/local/bin/python', image, '-c', VERIFY_SCRIPT, String(settings.scale)]);
        if (!created || lifetime.signal.aborted) throw new Error('create_failed');
        const execution = await cli(['container', 'start', '--attach', '--interactive', name], { input: framed, signal: lifetime.signal, duration: timeoutMs, maxInputBytes: MAX_INPUT_BYTES + MAX_OUTPUT_BYTES + 4 });
        if (execution.ok && execution.stdout.toString().trim() === 'RELAY_UPSCALE_VIDEO_OK' && await exitedWith(name, lifetime.signal, 0)) {
          result = { success: true, content_verified: true, publication_approved: false, termination_confirmed: true };
        }
      } catch { /* Never publish parser diagnostics or filesystem information. */ }
      finally {
        lifetime.close();
        input.destroy?.(); source?.destroy?.(); framed.destroy();
        const removed = !attempted || await remove(name);
        if (lifetime.expired || signal?.aborted) result = failed(lifetime.expired ? 'upscale_timeout' : 'upscale_cancelled');
        if (!removed || quarantined) { quarantined = true; result = failed('upscale_termination_unconfirmed', false); }
        occupied = quarantined;
      }
      return result;
    },
    async runStream(payload, session = {}, input, output) {
      const settings = validateUpscalePayload(payload);
      if (!settings) { input?.destroy?.(); return failed('upscale_payload_invalid'); }
      if (!configured() || quarantined) { input?.destroy?.(); return failed('upscale_operator_configuration_required', !quarantined); }
      if (occupied || session.signal?.aborted) { input?.destroy?.(); return failed(occupied ? 'upscale_busy' : 'upscale_cancelled'); }
      if (!input?.[Symbol.asyncIterator] || !output?.write) { input?.destroy?.(); return failed('upscale_stream_invalid'); }
      const barrier = session.videoBarrier;
      const allocatorOom = session.videoAllocatorOom === VIDEO_OOM_CASE;
      const instrumented = barrier || allocatorOom;
      if (instrumented && (options.operatorVideoLifecycleAcceptance !== true || options.operatorFaultAcceptance !== true ||
          (barrier && (allocatorOom || !Object.hasOwn(VIDEO_BARRIER_CASES, barrier.testCase) ||
            settings.scale !== VIDEO_BARRIER_CASES[barrier.testCase].scale || typeof barrier.onPhase !== 'function')) ||
          (allocatorOom && settings.scale !== VIDEO_OOM_SPEC.scale))) {
        input.destroy?.();
        return failed('upscale_acceptance_case_invalid');
      }
      const nonce = instrumented ? crypto.randomBytes(16).toString('hex') : undefined;
      const command = instrumented ? ['-c', allocatorOom ? VIDEO_OOM_WORKER : VIDEO_BARRIER_WORKER, String(settings.scale), nonce]
        : ['/opt/relay/experiment.py', String(settings.scale)];
      let allocatorMarkerObserved = false;
      const observeAllocatorOom = allocatorOom ? observeVideoMarker(VIDEO_OOM_MARKER, nonce, () => { allocatorMarkerObserved = true; }) : undefined;
      occupied = true;
      const name = `relay-upscale-${crypto.randomUUID()}`;
      const lifetime = deadline(session.signal);
      let attempted = false, result = failed('upscale_sandbox_failed');
      try {
        attempted = true;
        const created = await create(['container', 'create', '--interactive', '--name', name, '--pull', 'never', '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--gpus', 'device=0', '--cpus', '2', '--memory', '3g', '--memory-swap', '3g', '--pids-limit', '64', '--ulimit', 'core=0', '--ulimit', `fsize=${MAX_OUTPUT_BYTES}:${MAX_OUTPUT_BYTES}`, '--stop-timeout', '1', '--log-driver', 'none', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=512m,mode=1777', '--env', 'NVIDIA_DRIVER_CAPABILITIES=compute,utility', '--env', 'RELAY_UPSCALE_PROTOTYPE=offline-container-experiment', '--env', 'OMP_NUM_THREADS=2', '--env', 'OPENBLAS_NUM_THREADS=1', '--entrypoint', '/usr/local/bin/python', image, ...command]);
        if (!created || lifetime.signal.aborted) throw new Error('create_failed');
        const execution = await cli(['container', 'start', '--attach', '--interactive', name], { signal: lifetime.signal, input, output, duration: timeoutMs,
          barrier: barrier && { ...barrier, nonce }, onStderr: observeAllocatorOom });
        if (barrier) {
          const code = { barrier_timeout: 'upscale_timeout', cancelled: 'upscale_cancelled' }[execution.barrierStop];
          result = failed(code || 'upscale_acceptance_barrier_unverified');
          if (execution.barrierStop) result.barrier_stop = execution.barrierStop;
        } else if (allocatorOom) {
          const verified = allocatorMarkerObserved && !execution.reason && !execution.ok && execution.termination_confirmed === true &&
            execution.bytes === 0 && await exitedWith(name, lifetime.signal, VIDEO_OOM_EXIT_CODE);
          result = failed(verified ? 'upscale_cuda_allocator_oom' : 'upscale_acceptance_oom_unverified');
        } else if (!execution.ok) result = failed(`upscale_${execution.reason || 'failed'}`);
        else if (!execution.bytes) result = failed('upscale_output_empty');
        else {
          result = await exitedWith(name, lifetime.signal, 0) ? { success: true, backend: 'cuda-realesrgan', mime_type: 'video/x-matroska', size_bytes: execution.bytes, termination_confirmed: true, content_verified: false, publication_approved: false } : failed('upscale_exit_unconfirmed');
        }
      } catch { result = failed('upscale_sandbox_failed'); }
      finally {
        lifetime.close();
        input.destroy?.();
        const removed = !attempted || await remove(name);
        if (!result.barrier_stop && (lifetime.expired || session.signal?.aborted)) result = failed(lifetime.expired ? 'upscale_timeout' : 'upscale_cancelled');
        if (!removed || quarantined) { quarantined = true; result = failed('upscale_termination_unconfirmed', false); }
        occupied = quarantined;
      }
      return result;
    },
  };
}
module.exports = { createUpscaleVideoSandbox, validateUpscalePayload, MAX_INPUT_BYTES, MAX_OUTPUT_BYTES, EXPERIMENT_IMAGE };

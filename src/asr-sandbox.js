'use strict';

// Optional, unconnected worker. Never invokes the host ASR/Python implementation.
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { setTimeout: delay } = require('timers/promises');
const { OPERATOR_MEDIA_CPU_ARGS } = require('./media-operator-probe-config');
const { createAsrProgress, TOKEN_ENV } = require('./asr-whisper-evidence');
const MAX_INPUT_BYTES = 20 * 1024 ** 2;
const MAX_OUTPUT_BYTES = 8 * 1024 ** 2;
const MAX_DURATION_SECONDS = 600;
const MAX_LEGACY_SETTINGS_BYTES = 256 * 1024;
const supportsAsrSandboxPlatform = platform => platform === 'linux' || platform === 'win32';
// Reserved exit statuses emitted by the offline, source-verified Qwen operator overlay.
const QWEN_DIAGNOSTIC_CODES = Object.freeze({
  20: 'asr_qwen_audio_decode_failed',
  21: 'asr_qwen_cuda_initialization_failed',
  22: 'asr_qwen_runtime_import_failed',
  23: 'asr_qwen_model_load_failed',
  24: 'asr_qwen_audio_preparation_failed',
  25: 'asr_qwen_inference_failed',
  26: 'asr_qwen_result_failed',
  27: 'asr_qwen_cuda_out_of_memory',
});
const failed = (code, confirmed = true) => ({ success: false, code, termination_confirmed: confirmed });

// A separate contract for the existing base64 API. Model paths and provider are
// fixed by the operator's image, never accepted from a transcription payload.
function validateLegacyAsrSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['language', 'reference_text'].includes(key))) return null;
  const language = value.language || null, reference_text = value.reference_text || '';
  if (language !== null && (typeof language !== 'string' || !/^[a-zA-Z]{2,32}(?:-[a-zA-Z]{2,8})?$/.test(language))) return null;
  if (typeof reference_text !== 'string' || reference_text.length > 65536 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(reference_text)) return null;
  return { language, reference_text };
}

function validateAsrSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['language'].includes(key))) return null;
  const language = value.language ?? null;
  if (language !== null && (typeof language !== 'string' || !/^[a-z]{2,3}$/.test(language))) return null;
  return { language };
}
function srtTime(seconds) {
  const total = Math.round(seconds * 1000);
  return `${String(Math.floor(total / 3600000)).padStart(2, '0')}:${String(Math.floor(total / 60000) % 60).padStart(2, '0')}:${String(Math.floor(total / 1000) % 60).padStart(2, '0')},${String(total % 1000).padStart(3, '0')}`;
}
function parseResult(data) {
  if (!Buffer.isBuffer(data) || data.length > MAX_OUTPUT_BYTES) throw new Error('output_invalid');
  const value = JSON.parse(data.toString('utf8'));
  const clean = text => typeof text === 'string' && text.length <= 1024 * 1024 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text);
  if (!value || typeof value !== 'object' || !clean(value.text) || !Number.isFinite(value.duration) || value.duration <= 0 || value.duration > MAX_DURATION_SECONDS || typeof value.language !== 'string' || !/^[a-z]{2,3}$/.test(value.language)) throw new Error('output_invalid');
  function timestamps(items, field, limit) {
    if (!Array.isArray(items) || items.length > limit) throw new Error('output_invalid');
    let previous = 0;
    return items.map(item => {
      if (!item || !clean(item[field]) || !Number.isFinite(item.start) || !Number.isFinite(item.end) || item.start < previous || item.end < item.start || item.end > value.duration + 0.1) throw new Error('output_invalid');
      previous = item.start;
      return { [field]: item[field], start: item.start, end: item.end };
    });
  }
  const words = timestamps(value.words, 'word', 50000), segments = timestamps(value.segments, 'text', 10000);
  if (value.text.trim() && (!words.length || !segments.length)) throw new Error('word_timestamps_missing');
  const srt = segments.map((item, index) => `${index + 1}\n${srtTime(item.start)} --> ${srtTime(item.end)}\n${item.text.replace(/\s+/g, ' ').trim()}\n`).join('\n');
  return { text: value.text, language: value.language, duration: value.duration, words, segments, srt };
}

function createAsrSandbox(options = {}) {
  const executable = options.dockerExecutable || '', image = options.imageId || '';
  const platform = options.platform || process.platform, spawnProcess = options.spawn || spawn;
  const timeoutMs = options.timeoutMs ?? 900000;
  const stopGraceMs = 1000;
  const operatorDiagnostics = options.legacyContract === true && options.operatorProbe === true && options.verifyRemoval === true;
  const qwenEvidence = options.qwenDiagnostic === true && typeof options.onQwenForward === 'function';
  const requestInferenceCancellation = qwenEvidence ? options.onQwenForward : options.onWhisperDecode;
  const collectInferenceEvidence = options.legacyContract === true && options.operatorProbe === true &&
    options.verifyRemoval === true && typeof requestInferenceCancellation === 'function';
  let occupied = false, quarantined = false;
  const configured = () => options.enabled === true && supportsAsrSandboxPlatform(platform) && typeof executable === 'string' && path.isAbsolute(executable) && /^sha256:[a-f0-9]{64}$/.test(image) && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 1800000;
  function cli(args, { input, prefix, signal, duration = 10000, limit = 65536, onStderr } = {}) {
    return new Promise(resolve => {
      let child, timer, stopTimer, reason = '', closed = false, done = false, closing = false, bytes = 0, errors = 0, parts = [], feed = Promise.resolve();
      const settle = (code, confirmed = true) => {
        if (done) return; done = true;
        clearTimeout(timer); clearTimeout(stopTimer); signal?.removeEventListener('abort', abort);
        if (!confirmed) quarantined = true;
        resolve({ ok: code === 0 && !reason && confirmed, code, reason, stdout: Buffer.concat(parts), termination_confirmed: confirmed });
      };
      const stop = why => {
        if (done) return; reason ||= why;
        if (!stopTimer) stopTimer = setTimeout(() => settle(-1, !child || closed), stopGraceMs);
        try { child?.kill('SIGKILL'); } catch {}
        child?.stdout?.destroy(); child?.stdin?.destroy(); input?.destroy();
        if (!child) settle(-1);
      };
      const abort = () => stop('cancelled');
      try {
        child = spawnProcess(executable, ['--host', platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock', ...args], { shell: false, windowsHide: true, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', ...(platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) }, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
        timer = setTimeout(() => stop('timeout'), duration);
        child.once('error', () => stop('cli_error'));
        if (input) {
          let count = 0;
          const bound = new Transform({ construct(cb) {
            // Bounded settings framing travels on stdin, never in inspectable
            // Docker configuration. Only media counts against MAX_INPUT_BYTES.
            if (prefix) this.push(prefix);
            cb();
          }, transform(chunk, enc, cb) {
            // Readable string chunks are decoded by Transform before this call;
            // count the resulting bytes, including multibyte UTF-8 input.
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc);
            count += bytes.length;
            cb(count > MAX_INPUT_BYTES ? new Error('input_limit') : null, bytes);
          } });
          feed = pipeline(input, bound, child.stdin).catch(() => { stop(count > MAX_INPUT_BYTES ? 'input_limit' : 'input_error'); });
        }
        child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > limit) stop('output_limit'); else if (!done) parts.push(Buffer.from(chunk)); });
        child.stderr.on('data', chunk => {
          errors += chunk.length;
          if (errors > 1024 * 1024) stop('output_limit');
          else if (!done && !reason) onStderr?.(chunk);
        });
        child.once('close', code => { closed = true; if (closing || done) return; closing = true; feed.then(() => settle(code)); });
        signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
      } catch { stop('cli_error'); }
    });
  }
  async function remove(name) {
    const result = await cli(['container', 'rm', '--force', name]);
    if (!options.verifyRemoval && result.ok && result.stdout.toString().trim() === name) return true;
    const inventory = await cli(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}']);
    return inventory.ok && inventory.stdout.toString().trim() === '';
  }
  async function inspect(name, options) {
    const result = await cli(['container', 'inspect', '--format', '{{json .State}}', name], options);
    if (!result.ok) return null;
    try { return JSON.parse(result.stdout.toString()); } catch { return null; }
  }
  async function start(name, io) {
    const execution = cli(['container', 'start', '--attach', '--interactive', name], io);
    if (typeof options.onContainerRunning !== 'function') return execution;
    // The operator test can cancel only after Docker independently observes its
    // exact container running. Keep cleanup behind the bounded inspect client.
    let finished = false;
    const result = execution.finally(() => { finished = true; });
    while (!finished && !io.signal?.aborted && !quarantined) {
      const state = await inspect(name, { duration: 2000 });
      if (!finished && !io.signal?.aborted && state?.Running === true && state.Status === 'running') {
        try { options.onContainerRunning(); } catch { /* The normal timeout still owns cleanup. */ }
        break;
      }
      if (!finished && !io.signal?.aborted) await delay(50);
    }
    return result;
  }

  async function inspectExactContainer(id, signal) {
    const format = '{"id":{{json .Id}},"image":{{json .Image}},"state":{{json .State}}}';
    const inspected = await cli(['container', 'inspect', '--format', format, id], { signal, duration: 2000 });
    if (!inspected.ok) return null;
    try {
      const { id: actualId, image: actualImage, state } = JSON.parse(inspected.stdout.toString());
      return actualId === id && actualImage === image ? state : null;
    } catch { return null; }
  }

  async function classifyOperatorExit(id, execution, signal) {
    if (!operatorDiagnostics || execution.reason || execution.termination_confirmed !== true || signal?.aborted) return null;
    const state = await inspectExactContainer(id, signal);
    if (state?.Running !== false || state.Status !== 'exited' || state.Error !== '' ||
      !Number.isInteger(state.ExitCode) || state.ExitCode !== execution.code || state.ExitCode === 0) return null;
    if (state.OOMKilled === true) return 'asr_container_out_of_memory';
    if (state.OOMKilled !== false) return null;
    const qwenCode = options.qwenDiagnostic === true ? QWEN_DIAGNOSTIC_CODES[state.ExitCode] : null;
    return qwenCode || 'asr_worker_exit_failed';
  }

  async function startInferenceEvidence(id, token, io) {
    const initial = await inspectExactContainer(id, io.signal);
    if (io.signal?.aborted) return { reason: 'cancelled' };
    if (initial?.Running !== false || initial.Status !== 'created') return { reason: 'evidence_image_unconfirmed' };

    const progress = createAsrProgress(token, requestInferenceCancellation, qwenEvidence);
    const attach = new AbortController();
    let killing, closeTimer;
    const abort = () => {
      if (!progress.canCancel()) { attach.abort(); return; }
      killing = cli(['container', 'kill', '--signal', 'SIGKILL', id], { duration: 2000 });
      killing.then(result => { if (!result.ok) attach.abort(); });
      closeTimer = setTimeout(() => attach.abort(), 5000);
    };
    io.signal?.addEventListener('abort', abort, { once: true });
    if (io.signal?.aborted) abort();
    let execution;
    try {
      // Keep reading stderr and stdout until the attached CLI closes normally.
      // Killing the client early could hide the worker's completion marker.
      execution = await cli(['container', 'start', '--attach', '--interactive', id],
        { ...io, signal: attach.signal, onStderr: progress.push });
    } finally {
      io.signal?.removeEventListener('abort', abort);
      clearTimeout(closeTimer);
    }
    const killed = await killing;
    if (!killed?.ok || killed.stdout.toString().trim() !== id || execution.termination_confirmed !== true ||
      execution.reason || execution.code !== 137 || execution.stdout.length !== 0 || !progress.verify()) {
      return { reason: io.signal?.aborted ? 'cancelled' : (execution.reason || 'inference_progress_unconfirmed') };
    }
    const exited = await inspectExactContainer(id);
    return {
      reason: 'cancelled',
      inferenceEvidence: exited?.Running === false && exited.Status === 'exited' &&
        exited.ExitCode === 137 && exited.OOMKilled === false && exited.Error === '',
    };
  }
  return {
    availability() { return { operational: false, connected: false, verified: false, configured: configured(), quarantined, host_mounts: false, gpu_memory_isolated: false, max_input_bytes: MAX_INPUT_BYTES, max_output_bytes: MAX_OUTPUT_BYTES, max_duration_seconds: MAX_DURATION_SECONDS }; },
    async run(payload, session = {}, input) {
      const settings = options.legacyContract === true ? validateLegacyAsrSettings(payload) : validateAsrSettings(payload);
      if (!settings) { input?.destroy?.(); return failed('asr_payload_invalid'); }
      let prefix;
      if (options.legacyContract === true) {
        const json = Buffer.from(JSON.stringify(settings), 'utf8');
        if (json.length > MAX_LEGACY_SETTINGS_BYTES) { input?.destroy?.(); return failed('asr_payload_invalid'); }
        const header = Buffer.alloc(4);
        header.writeUInt32BE(json.length);
        prefix = Buffer.concat([header, json]);
      }
      if (!configured() || quarantined) { input?.destroy?.(); return failed('asr_operator_configuration_required', !quarantined); }
      if (occupied || session.signal?.aborted) { input?.destroy?.(); return failed(occupied ? 'asr_busy' : 'asr_cancelled'); }
      if (!(input instanceof Readable)) return failed('asr_stream_invalid');
      occupied = true;
      const name = `relay-asr-${crypto.randomUUID()}`;
      let attempted = false, result = failed('asr_sandbox_failed');
      try {
        attempted = true;
        const evidenceToken = collectInferenceEvidence ? crypto.randomBytes(16).toString('hex') : '';
        const memory = options.legacyContract === true ? '16g' : '6g';
        const cpuShares = options.operatorProbe === true ? OPERATOR_MEDIA_CPU_ARGS : [];
        const settingsEnv = options.legacyContract === true ? [] : ['--env', `RELAY_ASR_SETTINGS=${JSON.stringify(settings)}`];
        if (evidenceToken) settingsEnv.push('--env', `${TOKEN_ENV}=${evidenceToken}`);
        const created = await cli(['container', 'create', '--interactive', '--name', name, '--pull', 'never', '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--gpus', 'device=0', '--cpus', '2', ...cpuShares, '--memory', memory, '--memory-swap', memory, '--pids-limit', '64', '--ulimit', 'core=0', '--ulimit', `fsize=${MAX_INPUT_BYTES}:${MAX_INPUT_BYTES}`, '--stop-timeout', '1', '--log-driver', 'none', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777', '--env', 'NVIDIA_DRIVER_CAPABILITIES=compute,utility', '--env', 'HF_HUB_OFFLINE=1', '--env', 'TRANSFORMERS_OFFLINE=1', '--env', 'OMP_NUM_THREADS=2', '--env', 'HOME=/tmp', ...settingsEnv, '--entrypoint', '/usr/bin/python3', image, options.legacyContract === true ? '/opt/relay/legacy_asr.py' : '/opt/relay/asr.py'], { signal: session.signal });
        if (!created.ok || !/^[a-f0-9]{64}\s*$/.test(created.stdout.toString())) throw new Error('create_failed');
        const id = created.stdout.toString().trim();
        const io = { signal: session.signal, input, prefix, duration: timeoutMs, limit: MAX_OUTPUT_BYTES };
        const execution = evidenceToken ? await startInferenceEvidence(id, evidenceToken, io) : await start(name, io);
        if (!execution.ok) {
          const diagnostic = await classifyOperatorExit(id, execution, session.signal);
          result = failed(diagnostic || `asr_${execution.reason || 'failed'}`);
          if (execution.inferenceEvidence === true) {
            result[qwenEvidence ? 'qwen_inference_interrupted' : 'whisper_inference_interrupted'] = true;
          }
        }
        else {
          const state = await inspect(name, { signal: session.signal });
          if (state?.Running !== false || state.Status !== 'exited' || state.ExitCode !== 0 || state.OOMKilled !== false) result = failed('asr_exit_unconfirmed');
          else {
            try { result = { success: true, backend: 'cuda', ...parseResult(execution.stdout), termination_confirmed: true }; }
            catch (error) {
              if (options.operatorProbe !== true) throw error;
              result = failed(error.message === 'word_timestamps_missing' ? 'asr_word_timestamps_missing' : 'asr_output_invalid');
            }
          }
        }
      } catch { result = failed('asr_sandbox_failed'); }
      finally {
        input.destroy();
        const removed = !attempted || await remove(name);
        if (!removed || quarantined) { quarantined = true; result = failed('asr_termination_unconfirmed', false); }
        occupied = quarantined;
      }
      return result;
    },
  };
}
module.exports = { createAsrSandbox, supportsAsrSandboxPlatform, validateAsrSettings, validateLegacyAsrSettings, parseResult, MAX_INPUT_BYTES, MAX_OUTPUT_BYTES, MAX_DURATION_SECONDS, MAX_LEGACY_SETTINGS_BYTES, QWEN_DIAGNOSTIC_CODES };

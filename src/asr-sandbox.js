'use strict';

// Optional, unconnected worker. Never invokes the host ASR/Python implementation.
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const MAX_INPUT_BYTES = 20 * 1024 ** 2;
const MAX_OUTPUT_BYTES = 8 * 1024 ** 2;
const MAX_DURATION_SECONDS = 600;
const failed = (code, confirmed = true) => ({ success: false, code, termination_confirmed: confirmed });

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
  let occupied = false, quarantined = false;
  const configured = () => options.enabled === true && ['linux', 'win32'].includes(platform) && typeof executable === 'string' && path.isAbsolute(executable) && /^sha256:[a-f0-9]{64}$/.test(image) && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 1800000;
  function cli(args, { input, signal, duration = 10000, limit = 65536 } = {}) {
    return new Promise(resolve => {
      let child, timer, done = false, closing = false, bytes = 0, errors = 0, parts = [], feed = Promise.resolve();
      const settle = (code, reason = '') => {
        if (done) return; done = true;
        clearTimeout(timer); signal?.removeEventListener('abort', abort);
        if (reason) {
          try { child?.kill('SIGKILL'); } catch {}
          child?.stdout?.destroy(); child?.stdin?.destroy(); input?.destroy();
        }
        resolve({ ok: code === 0 && !reason, reason, stdout: Buffer.concat(parts) });
      };
      const abort = () => settle(-1, 'cancelled');
      try {
        child = spawnProcess(executable, ['--host', platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock', ...args], { shell: false, windowsHide: true, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', ...(platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) }, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
        timer = setTimeout(() => settle(-1, 'timeout'), duration);
        child.once('error', () => settle(-1, 'cli_error'));
        if (input) {
          let count = 0;
          const bound = new Transform({ transform(chunk, enc, cb) {
            // Readable string chunks are decoded by Transform before this call;
            // count the resulting bytes, including multibyte UTF-8 input.
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc);
            count += bytes.length;
            cb(count > MAX_INPUT_BYTES ? new Error('input_limit') : null, bytes);
          } });
          feed = pipeline(input, bound, child.stdin).catch(() => { settle(-1, count > MAX_INPUT_BYTES ? 'input_limit' : 'input_error'); });
        }
        child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > limit) settle(-1, 'output_limit'); else if (!done) parts.push(Buffer.from(chunk)); });
        child.stderr.on('data', chunk => { errors += chunk.length; if (errors > 1024 * 1024) settle(-1, 'output_limit'); });
        child.once('close', code => { if (closing || done) return; closing = true; feed.then(() => settle(code)); });
        signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
      } catch { settle(-1, 'cli_error'); }
    });
  }
  async function remove(name) {
    const result = await cli(['container', 'rm', '--force', name]);
    if (result.ok && result.stdout.toString().trim() === name) return true;
    const inventory = await cli(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}']);
    return inventory.ok && inventory.stdout.toString().trim() === '';
  }
  return {
    availability() { return { operational: false, connected: false, verified: false, configured: configured(), quarantined, host_mounts: false, gpu_memory_isolated: false, max_input_bytes: MAX_INPUT_BYTES, max_output_bytes: MAX_OUTPUT_BYTES, max_duration_seconds: MAX_DURATION_SECONDS }; },
    async run(payload, session = {}, input) {
      const settings = validateAsrSettings(payload);
      if (!settings) { input?.destroy?.(); return failed('asr_payload_invalid'); }
      if (!configured() || quarantined) { input?.destroy?.(); return failed('asr_operator_configuration_required', !quarantined); }
      if (occupied || session.signal?.aborted) { input?.destroy?.(); return failed(occupied ? 'asr_busy' : 'asr_cancelled'); }
      if (!(input instanceof Readable)) return failed('asr_stream_invalid');
      occupied = true;
      const name = `relay-asr-${crypto.randomUUID()}`;
      let attempted = false, result = failed('asr_sandbox_failed');
      try {
        attempted = true;
        const created = await cli(['container', 'create', '--interactive', '--name', name, '--pull', 'never', '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--gpus', 'device=0', '--cpus', '2', '--memory', '6g', '--memory-swap', '6g', '--pids-limit', '64', '--ulimit', 'core=0', '--ulimit', `fsize=${MAX_INPUT_BYTES}:${MAX_INPUT_BYTES}`, '--stop-timeout', '1', '--log-driver', 'none', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777', '--env', 'NVIDIA_DRIVER_CAPABILITIES=compute,utility', '--env', 'HF_HUB_OFFLINE=1', '--env', 'TRANSFORMERS_OFFLINE=1', '--env', 'OMP_NUM_THREADS=2', '--env', 'HOME=/tmp', '--env', `RELAY_ASR_SETTINGS=${JSON.stringify(settings)}`, '--entrypoint', '/usr/bin/python3', image, '/opt/relay/asr.py'], { signal: session.signal });
        if (!created.ok || !/^[a-f0-9]{64}\s*$/.test(created.stdout.toString())) throw new Error('create_failed');
        const execution = await cli(['container', 'start', '--attach', '--interactive', name], { signal: session.signal, input, duration: timeoutMs, limit: MAX_OUTPUT_BYTES });
        if (!execution.ok) result = failed(`asr_${execution.reason || 'failed'}`);
        else {
          const inspected = await cli(['container', 'inspect', '--format', '{{json .State}}', name], { signal: session.signal });
          let state; try { state = JSON.parse(inspected.stdout.toString()); } catch {}
          if (!inspected.ok || state?.Running !== false || state.Status !== 'exited' || state.ExitCode !== 0 || state.OOMKilled !== false) result = failed('asr_exit_unconfirmed');
          else result = { success: true, backend: 'cuda', ...parseResult(execution.stdout), termination_confirmed: true };
        }
      } catch { result = failed('asr_sandbox_failed'); }
      finally {
        input.destroy();
        if (attempted && !await remove(name)) { quarantined = true; result = failed('asr_termination_unconfirmed', false); }
        occupied = quarantined;
      }
      return result;
    },
  };
}
module.exports = { createAsrSandbox, validateAsrSettings, parseResult, MAX_INPUT_BYTES, MAX_OUTPUT_BYTES, MAX_DURATION_SECONDS };

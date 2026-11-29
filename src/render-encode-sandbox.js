'use strict';

// Docker-only worker. Upload and artifact capabilities are owned by the caller.
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const MAX_INPUT_BYTES = 256 * 1024 ** 2;
const MAX_OUTPUT_BYTES = 512 * 1024 ** 2;
const failed = (code, confirmed = true) => ({ success: false, code, termination_confirmed: confirmed });
function validateEncodeSettings(value) {
  const allowed = new Set(['upload_id', 'preset', 'duration_seconds', 'width', 'source_mime_type']);
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.has(key)) || typeof value.upload_id !== 'string' || !UUID.test(value.upload_id)) return null;
  const preset = value.preset ?? 'h264-nvenc', duration_seconds = value.duration_seconds ?? 600, width = value.width ?? 1920;
  if (!['h264-nvenc', 'hevc-nvenc'].includes(preset) || !Number.isFinite(duration_seconds) || duration_seconds <= 0 || duration_seconds > 600 || !Number.isInteger(width) || width < 64 || width > 3840 || width % 2 || !['video/mp4', 'video/quicktime', 'video/webm'].includes(value.source_mime_type)) return null;
  return { upload_id: value.upload_id, preset, duration_seconds, width, source_mime_type: value.source_mime_type };
}
function createEncodeSandbox(options = {}) {
  const executable = options.dockerExecutable || '', image = options.imageId || '';
  const platform = options.platform || process.platform, spawnProcess = options.spawn || spawn;
  const timeoutMs = options.timeoutMs ?? 900000;
  const stopGraceMs = options.stopGraceMs ?? 1000;
  let occupied = false, quarantined = false;
  const configured = () => ['linux', 'win32'].includes(platform) && path.isAbsolute(executable) && /^sha256:[a-f0-9]{64}$/.test(image) && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 1800000 && Number.isSafeInteger(stopGraceMs) && stopGraceMs > 0 && stopGraceMs <= 5000;
  function cli(args, { input, output, signal, duration = 10000, maxInputBytes = MAX_INPUT_BYTES } = {}) {
    return new Promise(resolve => {
      let child, timer, stopTimer, closed = false, done = false, awaiting = false, reason = '', bytes = 0, errors = 0, parts = [], transfer = Promise.resolve(), feed = Promise.resolve();
      const settle = (code, confirmed) => {
        if (done) return; done = true; clearTimeout(timer); clearTimeout(stopTimer); signal?.removeEventListener('abort', abort);
        if (!confirmed) quarantined = true;
        resolve({ ok: code === 0 && !reason && confirmed, reason, stdout: Buffer.concat(parts), bytes, termination_confirmed: confirmed });
      };
      const finish = code => {
        if (done || awaiting) return; awaiting = true;
        if (reason) { child?.stdout.destroy(); child?.stdin?.destroy(); input?.destroy?.(); }
        Promise.all([transfer, feed]).catch(() => { reason ||= 'stream_error'; }).then(() => settle(code, true));
      };
      const stop = why => {
        if (done) return; reason ||= why;
        // A successful kill() request is not exit evidence. Bound the wait for
        // close and quarantine even if a separate daemon removal succeeds.
        if (!stopTimer) stopTimer = setTimeout(() => settle(-1, !child || closed), stopGraceMs);
        try { child?.kill('SIGKILL'); } catch {}
        child?.stdout.destroy(); child?.stdin?.destroy(); input?.destroy?.(); output?.destroy?.();
        if (!child) settle(-1, true);
      };
      const abort = () => stop('cancelled');
      try {
        child = spawnProcess(executable, ['--host', platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock', ...args], { shell: false, windowsHide: true, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', ...(platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) }, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
        if (input) {
          const bound = new Transform({ transform(chunk, enc, cb) { this.total = (this.total || 0) + chunk.length; cb(this.total > maxInputBytes ? new Error('input_limit') : null, chunk); } });
          feed = pipeline(input, bound, child.stdin).catch(() => stop('input_error'));
        }
        if (output) {
          const bound = new Transform({ transform(chunk, enc, cb) { bytes += chunk.length; cb(bytes > MAX_OUTPUT_BYTES ? new Error('output_limit') : null, chunk); } });
          transfer = pipeline(child.stdout, bound, output, { end: false }).catch(() => stop(bytes > MAX_OUTPUT_BYTES ? 'output_limit' : 'stream_error'));
        } else child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > 65536) stop('output_limit'); else parts.push(Buffer.from(chunk)); });
        child.stderr.on('data', chunk => { errors += chunk.length; if (errors > 1024 * 1024) stop('output_limit'); });
        child.once('error', () => stop('cli_error')); child.once('close', code => { closed = true; finish(code); });
        if (done) return;
        timer = setTimeout(() => stop('timeout'), duration);
        signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
      } catch { stop('cli_error'); }
    });
  }
  async function remove(name) {
    const result = await cli(['container', 'rm', '--force', name]);
    if (result.ok && result.stdout.toString().trim() === name) return true;
    const inventory = await cli(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}']);
    return inventory.ok && inventory.stdout.toString().trim() === '';
  }
  return {
    availability() { return { operational: false, execution_configured: configured() && !quarantined, content_verification_available: configured() && !quarantined, real_container_validated: false, quarantined, user_configured_host_mounts: false, nvidia_driver_injection: true, network: 'none_with_loopback', gpu_memory_isolated: false, max_input_bytes: MAX_INPUT_BYTES, max_output_bytes: MAX_OUTPUT_BYTES }; },
    async verifyVideo(payload, input, signal) {
      const settings = validateEncodeSettings(payload);
      if (!settings || !input?.[Symbol.asyncIterator]) { input?.destroy?.(); return failed('encode_verification_payload_invalid'); }
      if (!configured() || quarantined || occupied || signal?.aborted) { input.destroy?.(); return failed(quarantined ? 'encode_termination_unconfirmed' : 'encode_verification_unavailable', !quarantined); }
      occupied = true;
      const name = `relay-encode-verify-${crypto.randomUUID()}`;
      let attempted = false, result = failed('encode_video_invalid');
      try {
        attempted = true;
        const created = await cli(['container', 'create', '--interactive', '--name', name, '--pull', 'never', '--runtime', 'runc', '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--cpus', '2', '--memory', '2g', '--memory-swap', '2g', '--pids-limit', '64', '--ulimit', 'core=0', '--ulimit', `fsize=${MAX_OUTPUT_BYTES}:${MAX_OUTPUT_BYTES}`, '--log-driver', 'none', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=576m,mode=1777', '--env', 'NVIDIA_VISIBLE_DEVICES=void', '--env', `RELAY_ENCODE_SETTINGS=${JSON.stringify(settings)}`, '--entrypoint', '/usr/bin/python3', image, '/opt/relay/verify.py']);
        if (!created.ok || !/^[a-f0-9]{64}\s*$/.test(created.stdout.toString())) throw new Error('create_failed');
        const execution = await cli(['container', 'start', '--attach', '--interactive', name], { input, signal, duration: timeoutMs, maxInputBytes: MAX_OUTPUT_BYTES });
        if (execution.ok && execution.stdout.toString().trim() === 'RELAY_ENCODE_VIDEO_OK') {
          const inspected = await cli(['container', 'inspect', '--format', '{{json .State}}', name]);
          let state; try { state = JSON.parse(inspected.stdout.toString()); } catch {}
          if (inspected.ok && state?.Running === false && state.Status === 'exited' && state.ExitCode === 0 && state.OOMKilled === false) result = { success: true, content_verified: true, publication_approved: false, termination_confirmed: true };
        }
      } catch { /* Never publish parser diagnostics or filesystem information. */ }
      finally {
        input.destroy?.();
        const removed = !attempted || await remove(name);
        if (!removed || quarantined) { quarantined = true; result = failed('encode_termination_unconfirmed', false); }
        occupied = quarantined;
      }
      return result;
    },
    async runStream(payload, session = {}, input, output) {
      const settings = validateEncodeSettings(payload);
      if (!settings) { input?.destroy?.(); return failed('encode_payload_invalid'); }
      if (!configured() || quarantined) { input?.destroy?.(); return failed('encode_operator_configuration_required', !quarantined); }
      if (occupied || session.signal?.aborted) { input?.destroy?.(); return failed(occupied ? 'encode_busy' : 'encode_cancelled'); }
      if (!input?.[Symbol.asyncIterator] || !output?.write) { input?.destroy?.(); return failed('encode_stream_invalid'); }
      occupied = true;
      const name = `relay-encode-${crypto.randomUUID()}`;
      let attempted = false, result = failed('encode_sandbox_failed');
      try {
        attempted = true;
        const created = await cli(['container', 'create', '--interactive', '--name', name, '--pull', 'never', '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--gpus', 'device=0', '--cpus', '2', '--memory', '2g', '--memory-swap', '2g', '--pids-limit', '64', '--ulimit', 'core=0', '--ulimit', `fsize=${MAX_INPUT_BYTES}:${MAX_INPUT_BYTES}`, '--stop-timeout', '1', '--log-driver', 'none', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=320m,mode=1777', '--env', 'NVIDIA_DRIVER_CAPABILITIES=video,utility', '--env', `RELAY_ENCODE_SETTINGS=${JSON.stringify(settings)}`, '--entrypoint', '/usr/bin/python3', image, '/opt/relay/encode.py']);
        if (!created.ok || !/^[a-f0-9]{64}\s*$/.test(created.stdout.toString())) throw new Error('create_failed');
        const execution = await cli(['container', 'start', '--attach', '--interactive', name], { signal: session.signal, input, output, duration: timeoutMs });
        if (!execution.ok) result = failed(`encode_${execution.reason || 'failed'}`);
        else if (!execution.bytes) result = failed('encode_output_empty');
        else {
          const inspected = await cli(['container', 'inspect', '--format', '{{json .State}}', name]);
          let state; try { state = JSON.parse(inspected.stdout.toString()); } catch {}
          result = inspected.ok && state?.Running === false && state.Status === 'exited' && state.ExitCode === 0 && state.OOMKilled === false ? { success: true, backend: 'nvenc', mime_type: 'video/mp4', size_bytes: execution.bytes, termination_confirmed: true, content_verified: false, publication_approved: false } : failed('encode_exit_unconfirmed');
        }
      } catch { result = failed('encode_sandbox_failed'); }
      finally {
        input.destroy?.();
        const removed = !attempted || await remove(name);
        if (!removed || quarantined) { quarantined = true; result = failed('encode_termination_unconfirmed', false); }
        occupied = quarantined;
      }
      return result;
    },
  };
}
module.exports = { createEncodeSandbox, validateEncodeSettings, MAX_INPUT_BYTES, MAX_OUTPUT_BYTES };

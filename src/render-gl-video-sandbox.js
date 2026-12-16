'use strict';

const path = require('path');
const { randomUUID } = require('crypto');
const { spawn } = require('child_process');
const { Readable, Transform, Writable } = require('stream');
const { pipeline } = require('stream/promises');
const { StringDecoder } = require('string_decoder');
const { setTimeout: delay } = require('timers/promises');

const MAX_INPUT_BYTES = 256 * 1024 ** 2;
const MAX_OUTPUT_BYTES = 20 * 1024 ** 3;
const MAX_HEADER_BYTES = 256 * 1024;
const CONTROL_TIMEOUT_MS = 5000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const IMAGE = /^sha256:[a-f0-9]{64}$/;
const PAYLOAD_KEYS = new Set(['upload_id', 'entrypoint', 'fragment_shader', 'params', 'width', 'height', 'fps', 'duration_sec', 'output_format', 'timeout_sec']);

function preparePayload(payload, native) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(key => !PAYLOAD_KEYS.has(key))) return null;
  const { upload_id, entrypoint, params = {}, width, height, fps, duration_sec, output_format = 'mp4', timeout_sec = 3600 } = payload;
  const inRange = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
  if (typeof upload_id !== 'string' || !UUID.test(upload_id) ||
    typeof entrypoint !== 'string' || !entrypoint.endsWith('.py') || Buffer.byteLength(entrypoint) > 512 ||
    /[\\:\p{C}\p{Z}]/u.test(entrypoint.replaceAll(' ', '')) ||
    entrypoint.split('/').some(part => !part || part === '.' || part === '..') ||
    !params || typeof params !== 'object' || Array.isArray(params) ||
    !inRange(width, 2, 3840) || width % 2 || !inRange(height, 2, 2160) || height % 2 || !inRange(fps, 1, 60) ||
    !Number.isFinite(duration_sec) || duration_sec <= 0 || duration_sec > 7200 ||
    !['mp4', 'segments_zip'].includes(output_format) || !inRange(timeout_sec, 1, 7200)) return null;
  const settings = { upload_id, entrypoint, params, width, height, fps, duration_sec, output_format, timeout_sec };
  if (Object.hasOwn(payload, 'fragment_shader')) {
    const file = payload.fragment_shader;
    if (!native || typeof file !== 'string' || !/\.(frag|glsl)$/.test(file) || Buffer.byteLength(file) > 512 ||
      /[\\:\p{C}\p{Z}]/u.test(file.replaceAll(' ', '')) ||
      file.split('/').some(part => !part || part === '.' || part === '..')) return null;
    settings.fragment_shader = file;
  }
  if (native && (duration_sec > 600 || Math.round(duration_sec * fps) < 1 || output_format !== 'mp4')) return null;
  try {
    const json = Buffer.from(JSON.stringify(settings));
    return json.length <= MAX_HEADER_BYTES ? { settings, json } : null;
  } catch { return null; }
}

function validateGlVideoPayload(payload, native = false) { return preparePayload(payload, native)?.settings ?? null; }

function observeStderr(onProgress) {
  const decoder = new StringDecoder('utf8');
  const logTail = [];
  let line = '', truncated = false, gpuRenderer = null, benchmark, projectBenchmark, startedAt = 0, frames = -1, total = 0;
  function report(progress, fps) {
    try { onProgress?.({ progress, fps, gpu_renderer: gpuRenderer }); }
    catch { /* Reporting cannot interrupt the worker lifecycle. */ }
  }
  function readLine() {
    const raw = line.replace(/\r$/, '');
    const renderer = !truncated && /^GPU_RENDERER ([ -~]{1,256})$/.exec(raw);
    if (renderer && !gpuRenderer && /^(?:NVIDIA .+|D3D12 \(NVIDIA [^()]+\))$/.test(renderer[1])) {
      gpuRenderer = renderer[1];
      startedAt = performance.now();
      report(0, 0);
      return;
    }
    const progress = !truncated && /^PROGRESS (\d{1,6})\/([1-9]\d{0,5})$/.exec(raw);
    if (progress && gpuRenderer) {
      const current = Number(progress[1]), target = Number(progress[2]);
      if ((!total || total === target) && current > frames && current <= target) {
        frames = current;
        total = target;
        const elapsed = Math.max(performance.now() - startedAt, 1) / 1000;
        report(frames / total, Math.round(frames * 10 / elapsed) / 10);
      }
      return;
    }
    const timing = !truncated && /^BENCHMARK (render_ms=(\d{1,8}) total_ms=(\d{1,8}))$/.exec(raw);
    if (timing && gpuRenderer && Number(timing[2]) <= Number(timing[3])) {
      benchmark ??= timing[1];
      return;
    }
    const projectTiming = !truncated && /^PROJECT_BENCHMARK ([ -~]{1,256})$/.exec(raw);
    if (projectTiming) {
      projectBenchmark ??= projectTiming[1];
      return;
    }
    const clean = raw.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim();
    if (!clean) return;
    logTail.push(truncated ? `${clean}…` : clean);
    if (logTail.length > 200) logTail.shift();
  }
  function consume(text) {
    for (const [index, part] of text.split('\n').entries()) {
      if (index) {
        readLine();
        line = '';
        truncated = false;
      }
      if (line.length + part.length > 512) truncated = true;
      line += part.slice(0, 512 - line.length);
    }
  }
  return {
    write(chunk) { consume(decoder.write(chunk)); },
    end() { consume(decoder.end()); readLine(); },
    get logTail() { return logTail; },
    get gpuRenderer() { return gpuRenderer; },
    get benchmark() { return benchmark; },
    get projectBenchmark() { return projectBenchmark; },
  };
}

function inputWire(input, json) {
  return Readable.from((async function* () {
    const header = Buffer.alloc(8);
    header.writeBigUInt64BE(BigInt(json.length));
    yield header;
    yield json;
    let bytes = 0;
    for await (const chunk of input) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += data.length;
      if (bytes > MAX_INPUT_BYTES) throw Object.assign(new Error('GL Video upload exceeds the input limit'), { code: 'input_limit' });
      yield data;
    }
    if (!bytes) throw new Error('Empty GL Video upload');
  })(), { objectMode: false });
}

function createGlVideoSandbox({ enabled, imageId, dockerExecutable, platform = process.platform, spawn: spawnProcess = spawn,
  backend = 'egl', rendererExecutable, ffmpegExecutable, artifactRoot, allowProjectShaders = false } = {}) {
  const native = backend === 'wgl';
  const backendReady = backend === 'egl' || (native && platform === 'win32' &&
    [rendererExecutable, ffmpegExecutable].every(file => typeof file === 'string' && /^[a-z]:[\\/].+\.exe$/i.test(file)) &&
    path.win32.basename(rendererExecutable).toLowerCase() === 'glvideo.exe');
  const configured = backendReady && enabled === true && ['linux', 'win32'].includes(platform) &&
    typeof dockerExecutable === 'string' && (platform === 'win32' ? path.win32 : path.posix).isAbsolute(dockerExecutable) &&
    typeof imageId === 'string' && IMAGE.test(imageId);
  let occupied = false, quarantined = false;

  function cli(args, { lifetime, input, output, onStderr, timeout = CONTROL_TIMEOUT_MS } = {}) {
    return new Promise(resolve => {
      let child, timer, sink, settled = false, bytes = 0, stderrBytes = 0;
      const parts = [];
      const settle = (code, reason) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        lifetime?.signal.removeEventListener('abort', abort);
        resolve({ ok: code === 0 && !reason, code, reason, started: Boolean(child), stdout: Buffer.concat(parts), bytes });
      };
      const stop = reason => {
        if (settled) return;
        // A killed attach CLI provides no evidence about the container itself.
        settle(null, reason);
        try { child?.kill('SIGKILL'); } catch { /* The daemon cleanup still runs. */ }
        child?.stdout.destroy();
        child?.stderr.destroy();
        child?.stdin?.destroy();
        input?.destroy();
        sink?.destroy();
      };
      const abort = () => stop(lifetime.signal.reason);
      if (lifetime?.signal.aborted) { abort(); return; }
      try {
        child = spawnProcess(dockerExecutable, ['--host', platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock', ...args], {
          shell: false,
          windowsHide: true,
          env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', ...(platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) },
          stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        });
        child.once('error', () => stop('cli_error'));
        child.stderr.once('error', () => stop('cli_error'));
        const feed = input && pipeline(input, child.stdin).catch(error => stop(error.code === 'input_limit' ? 'input_limit' : 'input_error'));
        let transfer;
        if (output) {
          const limit = new Transform({ transform(chunk, encoding, done) {
            bytes += chunk.length;
            done(bytes > MAX_OUTPUT_BYTES ? new Error('GL Video output exceeds the output limit') : null, chunk);
          } });
          // A separate sink preserves the caller's EOF gate and its backpressure.
          sink = new Writable({ write(chunk, encoding, done) {
            try { output.write(chunk, done); } catch (error) { done(error); }
          } });
          transfer = pipeline(child.stdout, limit, sink).catch(() => stop(bytes > MAX_OUTPUT_BYTES ? 'output_limit' : 'stream_error'));
        } else {
          child.stdout.once('error', () => stop('cli_error'));
          child.stdout.on('data', chunk => {
            bytes += chunk.length;
            if (bytes > 65536) stop('cli_error');
            else parts.push(Buffer.from(chunk));
          });
        }
        child.stderr.on('data', chunk => {
          if (settled) return;
          stderrBytes += chunk.length;
          if (stderrBytes > (output ? 8 * 1024 ** 2 : 65536)) stop('log_limit');
          else onStderr?.(chunk);
        });
        child.once('close', code => {
          Promise.all([feed, transfer]).then(() => settle(code));
        });
        timer = setTimeout(() => stop('timeout'), timeout);
        lifetime?.signal.addEventListener('abort', abort, { once: true });
        if (lifetime?.signal.aborted) abort();
      } catch { stop('cli_error'); }
    });
  }

  async function removeContainer(name, interruptedCreate) {
    let removalConfirmed = false;
    for (const pause of [0, 100, 300]) {
      if (pause) await delay(pause);
      const removed = await cli(['container', 'rm', '--force', name]);
      removalConfirmed ||= removed.ok && removed.stdout.toString().trim() === name;
      const inventory = await cli(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}']);
      // An interrupted create can reach Docker after an initially empty inventory.
      if (inventory.ok && !inventory.stdout.toString().trim() && (!interruptedCreate || removalConfirmed)) return true;
    }
    return false;
  }

  return {
    availability() { return { operational: configured && !quarantined, quarantined }; },
    async runStream(payload, session = {}, input, output, onProgress) {
      const diagnostics = observeStderr(onProgress);
      const result = (code, terminationConfirmed = true) => ({
        success: code === null,
        code: code === null ? null : `gl_video_${code}`,
        termination_confirmed: terminationConfirmed,
        log_tail: diagnostics.logTail,
        // A rejected probe is useful diagnostics, never authorization to publish.
        gpu_renderer: diagnostics.gpuRenderer ?? (code !== null
          ? diagnostics.logTail.find(line => line.startsWith('ERROR NVIDIA EGL OpenGL 3.3 core required, renderer='))
            ?.match(/renderer=(.{1,256}), version=/)?.[1] ?? null : null),
        ...(code === null && diagnostics.benchmark ? { benchmark: diagnostics.benchmark } : {}),
        ...(code === null && diagnostics.projectBenchmark ? { project_benchmark: diagnostics.projectBenchmark } : {}),
      });
      const prepared = preparePayload(payload, native);
      let unavailable;
      if (!prepared) unavailable = 'payload_invalid';
      else if (prepared.settings.fragment_shader && allowProjectShaders !== true) unavailable = 'project_shaders_disabled';
      else if (quarantined) unavailable = 'termination_quarantined';
      else if (!configured) unavailable = 'unavailable';
      else if (occupied) unavailable = 'busy';
      else if (session.signal?.aborted) unavailable = 'cancelled';
      else if (!input?.[Symbol.asyncIterator] || !input.destroy || !input.on || !output?.write || !output.on || output.destroyed || output.writableEnded) unavailable = 'stream_invalid';
      if (unavailable) {
        input?.destroy?.();
        return result(unavailable, !quarantined);
      }

      const { settings, json } = prepared;
      // Only fixed-size data crosses from the project into the native renderer.
      // The largest permitted plan is under 87 MiB, independent of MP4 size.
      const baseBytes = 4 * (settings.width * settings.height + Math.round(settings.duration_sec * settings.fps))
        + 2 * Math.round(settings.duration_sec * 48000);
      const plan = native ? Buffer.alloc(baseBytes + (settings.fragment_shader ? 4 + 65536 : 0)) : null;
      let received = 0;
      const destination = native ? new Writable({ write(chunk, encoding, done) {
        if (received + chunk.length > plan.length) return done(new Error('Invalid WGL plan length'));
        received += chunk.copy(plan, received);
        done();
      } }) : output;
      if (native) destination.on('error', () => {});
      occupied = true;
      const name = `relay-gl-video-${randomUUID()}`;
      const lifetime = new AbortController();
      const cancel = () => lifetime.abort('cancelled');
      const inputFailure = () => lifetime.abort('input_error');
      const outputFailure = () => lifetime.abort('stream_error');
      session.signal?.addEventListener('abort', cancel, { once: true });
      input.on('error', inputFailure);
      output.on('error', outputFailure);
      output.on('close', outputFailure);
      const timer = setTimeout(() => lifetime.abort('timeout'), settings.timeout_sec * 1000);
      let code = 'sandbox_failed', interruptedCreate = false, cleaned = false;
      try {
        // Allow create to finish before cancelling. A client kill cannot undo a daemon request.
        const created = await cli(['container', 'create', '--interactive', '--name', name, '--pull', 'never',
          '--read-only', '--network', 'none', '--ipc', 'none', '--user', '0:0', '--cap-drop', 'ALL',
          '--cap-add', 'SETUID', '--cap-add', 'SETGID', '--cap-add', 'KILL', '--security-opt', 'no-new-privileges=true',
          ...(native ? ['--env', 'NVIDIA_VISIBLE_DEVICES=void'] :
            ['--gpus', 'all', '--env', 'NVIDIA_DRIVER_CAPABILITIES=graphics,video,compute,utility']),
          '--cpus', '4', '--cpu-shares', '128', '--memory', '32g', '--memory-swap', '32g', '--pids-limit', '128',
          '--env', 'OMP_NUM_THREADS=4', '--env', 'OPENBLAS_NUM_THREADS=1',
          '--ulimit', 'core=0', '--ulimit', `fsize=${MAX_OUTPUT_BYTES}:${MAX_OUTPUT_BYTES}`,
          '--stop-timeout', '1', '--log-driver', 'none',
          '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=20g,mode=1777',
          '--tmpfs', '/output:rw,nosuid,nodev,noexec,size=20g,mode=1777',
          '--entrypoint', '/usr/bin/nice', imageId, '-n', '10', '/usr/local/bin/python', '-I', '-u', '/opt/gl-video/bootstrap.py',
          ...(native ? ['--prepare-wgl'] : [])]);
        interruptedCreate = created.started && (!Number.isInteger(created.code) || Boolean(created.reason));
        if (created.ok && /^[a-f0-9]{64}$/.test(created.stdout.toString().trim()) && !lifetime.signal.aborted) {
          const execution = await cli(['container', 'start', '--attach', '--interactive', name], {
            lifetime, input: inputWire(input, json), output: destination, onStderr: diagnostics.write, timeout: settings.timeout_sec * 1000,
          });
          diagnostics.end();
          if (!execution.ok) code = execution.reason || 'render_failed';
          else if (native && (settings.fragment_shader ? received <= baseBytes + 4 : received !== baseBytes)) code = 'invalid_plan';
          else if (!native && !diagnostics.gpuRenderer) code = 'gpu_unconfirmed';
          else if (!execution.bytes) code = 'output_empty';
          else {
            const inspected = await cli(['container', 'inspect', '--format', '{{json .State}}', name], { lifetime });
            let state;
            try { state = JSON.parse(inspected.stdout.toString()); } catch { /* An unreadable state is unconfirmed. */ }
            code = inspected.ok && state?.Running === false && state.Status === 'exited' && state.ExitCode === 0 && state.OOMKilled === false
              ? null : 'exit_unconfirmed';
          }
        }
        if (native && code === null) {
          cleaned = await removeContainer(name, interruptedCreate);
          if (!cleaned) {
            quarantined = true;
            return result('termination_unconfirmed', false);
          }
          if (lifetime.signal.aborted) return result(lifetime.signal.reason);
          const { runNativeVideo } = require('./gl-video-native');
          const rendered = await runNativeVideo({ settings, plan: plan.subarray(0, received), rendererExecutable, ffmpegExecutable, artifactRoot, output,
            signal: lifetime.signal, onProgress });
          if (rendered.termination_confirmed !== true) quarantined = true;
          return rendered;
        }
      } catch {
        if (native && cleaned) quarantined = true;
        code = 'sandbox_failed';
      } finally {
        input.destroy();
        if (native) destination.destroy();
        if (!cleaned && !quarantined && !await removeContainer(name, interruptedCreate)) quarantined = true;
        clearTimeout(timer);
        session.signal?.removeEventListener('abort', cancel);
        input.removeListener('error', inputFailure);
        output.removeListener('error', outputFailure);
        output.removeListener('close', outputFailure);
        occupied = quarantined;
      }
      if (quarantined) return result('termination_unconfirmed', false);
      return result(lifetime.signal.aborted ? lifetime.signal.reason : code);
    },
  };
}

module.exports = { createGlVideoSandbox, validateGlVideoPayload, MAX_INPUT_BYTES, MAX_OUTPUT_BYTES };

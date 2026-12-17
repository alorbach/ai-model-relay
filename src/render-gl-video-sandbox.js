'use strict';

const path = require('path');
const os = require('os');
const { promises: fs, createReadStream, createWriteStream } = require('fs');
const { randomUUID } = require('crypto');
const { spawn } = require('child_process');
const { Readable, Transform, Writable } = require('stream');
const { finished, pipeline } = require('stream/promises');
const { StringDecoder } = require('string_decoder');
const { setTimeout: delay } = require('timers/promises');
const { WGL_OPTION_KEYS, normalizeWglOptions } = require('./gl-video-options');

const MAX_INPUT_BYTES = 256 * 1024 ** 2;
const WGL_MAX_INPUT_BYTES = 512 * 1024 ** 2;
const WGL_MAX_FRAGMENT_SHADER_BYTES = 128 * 1024;
const WGL_MAX_TEXTURE_BYTES = 8 * 4 * 8192 ** 2;
const MAX_OUTPUT_BYTES = 20 * 1024 ** 3;
const MAX_HEADER_BYTES = 256 * 1024;
const CONTROL_TIMEOUT_MS = 5000;
const FAILURE_LOG_DRAIN_MS = 500;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const IMAGE = /^sha256:[a-f0-9]{64}$/;
const PAYLOAD_KEYS = new Set(['upload_id', 'entrypoint', 'fragment_shader', 'post_fragment_shader', 'params', 'width', 'height', 'fps', 'duration_sec', 'output_format', 'timeout_sec', ...WGL_OPTION_KEYS]);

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
  if (!normalizeWglOptions(payload, settings, native)) return null;
  for (const key of ['fragment_shader', 'post_fragment_shader']) {
    if (!Object.hasOwn(payload, key)) continue;
    if (key === 'post_fragment_shader' && (settings.plan_version !== 2 || !settings.fragment_shader)) return null;
    const file = payload[key];
    if (!native || typeof file !== 'string' || !/\.(frag|glsl)$/.test(file) || Buffer.byteLength(file) > 512 ||
      /[\\:\p{C}\p{Z}]/u.test(file.replaceAll(' ', '')) ||
      file.split('/').some(part => !part || part === '.' || part === '..')) return null;
    settings[key] = file;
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

function inputWire(input, json, maxBytes, mux) {
  return Readable.from((async function* () {
    const header = Buffer.alloc(8);
    header.writeBigUInt64BE(BigInt(json.length));
    yield header;
    yield json;
    if (mux) {
      const archiveLength = Buffer.alloc(8);
      archiveLength.writeBigUInt64LE(BigInt(mux.archiveSize));
      yield archiveLength;
    }
    let bytes = 0;
    // The attach CLI may close stdin before reporting the worker's failure on stderr.
    // The caller owns upload destruction, including when that pipe closes early.
    for await (const chunk of input.iterator?.({ destroyOnReturn: false }) ?? input) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += data.length;
      if (bytes > maxBytes || (mux && bytes > mux.archiveSize)) {
        throw Object.assign(new Error('GL Video upload exceeds the input limit'), { code: 'input_limit' });
      }
      yield data;
    }
    if (!bytes) throw new Error('Empty GL Video upload');
    if (mux) {
      if (bytes !== mux.archiveSize) throw new Error('Incomplete GL Video upload');
      let videoBytes = 0;
      for await (const chunk of createReadStream(mux.videoFile, { signal: mux.signal })) {
        videoBytes += chunk.length;
        if (videoBytes > MAX_OUTPUT_BYTES) throw new Error('GL Video mux input exceeds the video limit');
        yield chunk;
      }
      if (!videoBytes) throw new Error('Empty GL Video mux input');
    }
  })(), { objectMode: false });
}

function createGlVideoSandbox({ enabled, imageId, dockerExecutable, platform = process.platform, spawn: spawnProcess = spawn,
  backend = 'egl', rendererExecutable, ffmpegExecutable, artifactRoot, allowProjectShaders = false, tempRoot = os.tmpdir(),
  statfs = fs.statfs } = {}) {
  const native = backend === 'wgl';
  const backendReady = backend === 'egl' || (native && platform === 'win32' &&
    [rendererExecutable, ffmpegExecutable].every(file => typeof file === 'string' && /^[a-z]:[\\/].+\.exe$/i.test(file)) &&
    path.win32.basename(rendererExecutable).toLowerCase() === 'glvideo.exe');
  const configured = backendReady && enabled === true && ['linux', 'win32'].includes(platform) &&
    typeof dockerExecutable === 'string' && (platform === 'win32' ? path.win32 : path.posix).isAbsolute(dockerExecutable) &&
    typeof imageId === 'string' && IMAGE.test(imageId);
  let occupied = false, quarantined = false;

  async function hasPlanCapacity(bytes) {
    try {
      const { bavail, bsize } = await statfs(tempRoot, { bigint: true });
      return bavail >= 0n && bsize > 0n && bavail * bsize >= BigInt(bytes);
    } catch { return false; }
  }

  function cli(args, { lifetime, input, output, closeOutput = false, outputLimit = MAX_OUTPUT_BYTES,
    onStderr, timeout = CONTROL_TIMEOUT_MS } = {}) {
    return new Promise(resolve => {
      let child, timer, sink, inputPipeDrain, settled = false, bytes = 0, stderrBytes = 0;
      const parts = [];
      const settle = (code, reason) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(inputPipeDrain);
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
      const drainInputPipeFailure = () => {
        // A failed attach can close stdin before delivering its exit status and diagnostics.
        if (!settled && !inputPipeDrain) inputPipeDrain = setTimeout(() => stop('input_error'), FAILURE_LOG_DRAIN_MS);
      };
      const inputFailure = error => {
        if (['EPIPE', 'EOF', 'ECONNRESET', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code)) drainInputPipeFailure();
        else stop(error.code === 'input_limit' ? 'input_limit' : 'input_error');
      };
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
        if (input) {
          child.stdin.on('error', inputFailure);
          child.stdin.once('close', () => {
            if (!child.stdin.writableFinished) drainInputPipeFailure();
          });
        }
        const feed = input && pipeline(input, child.stdin).catch(inputFailure);
        let transfer;
        if (output) {
          const limit = new Transform({ transform(chunk, encoding, done) {
            bytes += chunk.length;
            done(bytes > outputLimit ? new Error('GL Video output exceeds the output limit') : null, chunk);
          } });
          // A separate sink preserves the caller's EOF gate and its backpressure.
          sink = closeOutput ? output : new Writable({ write(chunk, encoding, done) {
            try { output.write(chunk, done); } catch (error) { done(error); }
          } });
          transfer = pipeline(child.stdout, limit, sink).catch(() => stop(bytes > outputLimit ? 'output_limit' : 'stream_error'));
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
          // A failed attach no longer needs upload data. Its source may still be waiting for bytes.
          const uploaded = code === 0 && !inputPipeDrain ? feed : undefined;
          Promise.all([uploaded, transfer]).then(() => settle(code, code === 0 && inputPipeDrain ? 'input_error' : undefined));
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

  function createContainer(name, mode) {
    // Let create finish before cancelling. A client kill cannot undo a daemon request.
    return cli(['container', 'create', '--interactive', '--name', name, '--pull', 'never',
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
      ...(mode ? [mode] : [])]);
  }

  function createConfirmed(created) {
    return created.ok && /^[a-f0-9]{64}$/.test(created.stdout.toString().trim());
  }

  function createInterrupted(created) {
    return created.started && (!Number.isInteger(created.code) || Boolean(created.reason));
  }

  async function exitedSuccessfully(name, lifetime) {
    const inspected = await cli(['container', 'inspect', '--format', '{{json .State}}', name], { lifetime });
    if (!inspected.ok) return false;
    try {
      const state = JSON.parse(inspected.stdout.toString());
      return state?.Running === false && state.Status === 'exited' && state.ExitCode === 0 && state.OOMKilled === false;
    } catch { return false; }
  }

  return {
    availability() { return { operational: configured && !quarantined, quarantined }; },
    async runStream(payload, session = {}, input, output, onProgress, reopenUpload) {
      const diagnostics = observeStderr(onProgress);
      const muxDiagnostics = observeStderr();
      const muxLog = [];
      const logTail = (nativeLog = []) => [...diagnostics.logTail, ...nativeLog, ...muxDiagnostics.logTail, ...muxLog].slice(-200);
      const result = (code, terminationConfirmed = true) => ({
        success: code === null,
        code: code === null ? null : `gl_video_${code}`,
        termination_confirmed: terminationConfirmed,
        log_tail: logTail(),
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
      else if (prepared.settings.audio_copy && (typeof reopenUpload?.open !== 'function' ||
        !Number.isSafeInteger(reopenUpload.size) || reopenUpload.size < 1 || reopenUpload.size > WGL_MAX_INPUT_BYTES)) unavailable = 'stream_invalid';
      if (unavailable) {
        input?.destroy?.();
        return result(unavailable, !quarantined);
      }

      const { settings, json } = prepared;
      const planV2 = native && settings.plan_version === 2;
      const frameBytes = 4 * Math.round(settings.duration_sec * settings.fps);
      const samples48k = Math.round(settings.duration_sec * 48000);
      const shaderCount = settings.post_fragment_shader ? 2 : settings.fragment_shader ? 1 : 0;
      const shaderBytes = shaderCount * (4 + WGL_MAX_FRAGMENT_SHADER_BYTES);
      const baseBytes = 4 * settings.width * settings.height + frameBytes + 2 * samples48k;
      const maxPlanBytes = planV2
        ? 12 + 8 * 12 + 17 * frameBytes + WGL_MAX_TEXTURE_BYTES + 4 * samples48k + shaderBytes
        : baseBytes + shaderBytes;
      const minPlanV2Bytes = 12 + 12 + 17 * frameBytes + 4 + 4 * Math.round(settings.duration_sec * 44100)
        + 5 * shaderCount;
      const plan = native && !planV2 ? Buffer.alloc(maxPlanBytes) : null;
      let received = 0;
      let destination = plan ? new Writable({ write(chunk, encoding, done) {
        if (received + chunk.length > plan.length) return done(new Error('Invalid WGL plan length'));
        received += chunk.copy(plan, received);
        done();
      } }) : output;
      if (plan) destination.on('error', () => {});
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
      const muxAudio = async (videoFile, { signal = lifetime.signal } = {}) => {
        if (signal.aborted) throw new Error('GL Video audio mux cancelled');
        const muxName = `relay-gl-video-${randomUUID()}`;
        const muxLifetime = { signal };
        let archive, wire, interrupted = false, muxFailure;
        try {
          const created = await createContainer(muxName, '--mux-audio');
          interrupted = createInterrupted(created);
          if (!createConfirmed(created) || signal.aborted) {
            muxFailure = signal.aborted ? 'cancelled' : 'create_failed';
          } else {
            archive = await reopenUpload.open();
            archive.on('error', () => {});
            wire = inputWire(archive, json, WGL_MAX_INPUT_BYTES, { archiveSize: reopenUpload.size, videoFile, signal });
            const execution = await cli(['container', 'start', '--attach', '--interactive', muxName], {
              lifetime: muxLifetime, input: wire, output, onStderr: muxDiagnostics.write, timeout: settings.timeout_sec * 1000,
            });
            if (!execution.ok) muxFailure = execution.reason || 'mux_failed';
            else if (!execution.bytes) muxFailure = 'output_empty';
            else if (!await exitedSuccessfully(muxName, muxLifetime)) muxFailure = 'exit_unconfirmed';
          }
        } catch { muxFailure = 'mux_failed'; }
        finally {
          archive?.destroy?.();
          muxDiagnostics.end();
          if (!await removeContainer(muxName, interrupted)) {
            quarantined = true;
            muxFailure = 'termination_unconfirmed';
          }
          if (wire) {
            wire.destroy();
            await finished(wire, { cleanup: true }).catch(() => {});
          }
        }
        if (muxFailure) {
          muxLog.push(`Audio mux failed (${muxFailure})`);
          throw new Error('GL Video audio mux failed');
        }
      };
      let code = 'sandbox_failed', createAttempted = false, interruptedCreate = false, cleaned = false;
      let planDirectory, planPath, planStream, rendered;
      try {
        if (planV2) {
          const room = await hasPlanCapacity(maxPlanBytes);
          if (lifetime.signal.aborted) return result(lifetime.signal.reason);
          if (!room) return result('insufficient_capacity');
        }
        createAttempted = true;
        const created = await createContainer(name, native ? '--prepare-wgl' : undefined);
        interruptedCreate = createInterrupted(created);
        if (createConfirmed(created) && !lifetime.signal.aborted) {
          if (planV2) {
            planDirectory = await fs.mkdtemp(path.join(tempRoot, 'relay-gl-video-plan-'));
            planPath = path.join(planDirectory, 'plan.bin');
            destination = planStream = createWriteStream(planPath, { flags: 'wx', mode: 0o600 });
            planStream.on('error', () => {});
          }
          const execution = await cli(['container', 'start', '--attach', '--interactive', name], {
            lifetime, input: inputWire(input, json, native ? WGL_MAX_INPUT_BYTES : MAX_INPUT_BYTES),
            output: destination, closeOutput: planV2, outputLimit: planV2 ? maxPlanBytes : MAX_OUTPUT_BYTES,
            onStderr: diagnostics.write, timeout: settings.timeout_sec * 1000,
          });
          if (planV2) received = execution.bytes;
          diagnostics.end();
          if (!execution.ok) code = execution.reason || 'render_failed';
          else if (native && (planV2 ? received < minPlanV2Bytes
            : shaderBytes ? received <= baseBytes + 4 : received !== baseBytes)) code = 'invalid_plan';
          else if (!native && !diagnostics.gpuRenderer) code = 'gpu_unconfirmed';
          else if (!execution.bytes) code = 'output_empty';
          else code = await exitedSuccessfully(name, lifetime) ? null : 'exit_unconfirmed';
        }
        if (native && code === null) {
          cleaned = await removeContainer(name, interruptedCreate);
          if (cleaned && !lifetime.signal.aborted) {
            const { runNativeVideo } = require('./gl-video-native');
            rendered = await runNativeVideo({ settings, plan: planV2 ? { path: planPath, size: received } : plan.subarray(0, received),
              rendererExecutable, ffmpegExecutable, artifactRoot, output, signal: lifetime.signal, onProgress,
              ...(settings.audio_copy ? { muxAudio } : {}) });
            if (!rendered.success || settings.audio_copy) rendered = { ...rendered, log_tail: logTail(rendered.log_tail) };
            if (rendered.termination_confirmed !== true) quarantined = true;
          }
          if (!cleaned) quarantined = true;
        }
      } catch {
        if (native && cleaned) quarantined = true;
        code = 'sandbox_failed';
      } finally {
        input.destroy();
        if (plan) destination.destroy();
        if (planStream) {
          planStream.destroy();
          await finished(planStream, { cleanup: true }).catch(() => {});
        }
        if (createAttempted && !cleaned && !quarantined && !await removeContainer(name, interruptedCreate)) quarantined = true;
        if (planDirectory) {
          try { await fs.rm(planDirectory, { recursive: true, force: true, maxRetries: 3 }); }
          catch { code = 'plan_cleanup_failed'; rendered = undefined; }
        }
        clearTimeout(timer);
        session.signal?.removeEventListener('abort', cancel);
        input.removeListener('error', inputFailure);
        output.removeListener('error', outputFailure);
        output.removeListener('close', outputFailure);
        occupied = quarantined;
      }
      if (rendered && (!quarantined || !rendered.termination_confirmed)) return rendered;
      if (quarantined) return result('termination_unconfirmed', false);
      return result(lifetime.signal.aborted ? lifetime.signal.reason : code);
    },
  };
}

module.exports = {
  createGlVideoSandbox, validateGlVideoPayload, MAX_INPUT_BYTES, MAX_OUTPUT_BYTES, WGL_MAX_INPUT_BYTES, WGL_MAX_FRAGMENT_SHADER_BYTES,
};

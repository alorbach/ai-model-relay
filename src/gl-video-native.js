'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable, Transform, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { StringDecoder } = require('node:string_decoder');

const MAX_OUTPUT_BYTES = 20 * 1024 ** 3;
// FFmpeg can finish a packet and update the MP4 index beyond its -fs threshold.
const ENCODER_FILE_LIMIT = MAX_OUTPUT_BYTES - 64 * 1024 ** 2;
const MAX_LOG_BYTES = 8 * 1024 ** 2;
const SAMPLE_RATE = 48000;

function localAbsolutePath(value) {
  return typeof value === 'string' && /^[a-z]:[\\/][^:\x00-\x1f]*$/i.test(value);
}

function cancellationCode(signal) {
  return ['timeout', 'stream_error'].includes(signal?.reason) ? signal.reason : 'cancelled';
}

function readPlan(settings, plan) {
  if (!settings || !Buffer.isBuffer(plan)) return null;
  const { width, height, fps, duration_sec: seconds } = settings;
  if (!Number.isInteger(width) || width < 2 || width > 3840 || width % 2 ||
      !Number.isInteger(height) || height < 2 || height > 2160 || height % 2 ||
      !Number.isInteger(fps) || fps < 1 || fps > 60 ||
      !Number.isFinite(seconds) || seconds <= 0 || seconds > 600) return null;
  const frames = Math.round(seconds * fps);
  const pixels = width * height;
  const textureEnd = frames * 4 + pixels * 4;
  const pcmEnd = textureEnd + Math.round(seconds * SAMPLE_RATE) * 2;
  if (!frames) return null;
  const custom = Object.hasOwn(settings, 'fragment_shader');
  if (custom) {
    const size = plan.length - pcmEnd - 4;
    if (size < 1 || size > 65536 || plan.readUInt32LE(pcmEnd) !== size) return null;
    for (const byte of plan.subarray(pcmEnd + 4)) {
      if ((byte < 32 && byte !== 9 && byte !== 10 && byte !== 13) || byte > 126) return null;
    }
  } else if (plan.length !== pcmEnd) return null;
  for (let offset = 0; offset < frames * 4; offset += 4) {
    const bass = plan.readFloatLE(offset);
    if (!Number.isFinite(bass) || bass < 0 || bass > 1) return null;
  }
  return {
    args: [...(custom ? ['--isolated'] : []), ...[width, height, fps, frames].map(String)],
    size: `${width}x${height}`, fps, frames, rawVideoBytes: frames * pixels * 3,
    input: [plan.subarray(0, textureEnd), ...(custom ? [plan.subarray(pcmEnd)] : [])],
    pcm: plan.subarray(textureEnd, pcmEnd),
    profileId: custom ? randomUUID() : null,
  };
}

function observeDiagnostics(frames, onProgress) {
  const log = [];
  let bytes = 0, lastFrame = -1, start = 0, gpuRenderer = null, benchmark = null;

  function report(frame) {
    const elapsed = Math.max(performance.now() - start, 1) / 1000;
    try { onProgress?.({ progress: frame / frames, fps: Math.round(frame * 10 / elapsed) / 10, gpu_renderer: gpuRenderer }); }
    catch { /* Reporting cannot interrupt the native worker. */ }
  }

  function attach(stream, renderer, stop) {
    const decoder = new StringDecoder('utf8');
    let line = '', overflow = false;
    function completeLine() {
      const raw = line.replace(/\r$/, '');
      if (renderer && !overflow) {
        const gpu = /^GPU_RENDERER (NVIDIA [ -~]{1,249})$/.exec(raw);
        if (gpu && !gpuRenderer) {
          gpuRenderer = gpu[1];
          start = performance.now();
          report(0);
          return;
        }
        const progress = /^PROGRESS (\d{1,6})\/([1-9]\d{0,5})$/.exec(raw);
        if (gpuRenderer && progress && Number(progress[2]) === frames) {
          const current = Number(progress[1]);
          if (current > lastFrame && current <= frames) {
            lastFrame = current;
            if (current) report(current);
          }
          return;
        }
        const timing = /^BENCHMARK (render_ms=(\d{1,8}(?:\.\d{1,3})?) total_ms=(\d{1,8}(?:\.\d{1,3})?))$/.exec(raw);
        if (gpuRenderer && lastFrame === frames && timing && Number(timing[2]) <= Number(timing[3])) {
          benchmark ??= timing[1];
          return;
        }
      }
      const clean = raw.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim();
      if (clean) {
        log.push(overflow ? `${clean}…` : clean);
        if (log.length > 200) log.shift();
      }
    }
    function consume(text) {
      for (const [index, part] of text.split('\n').entries()) {
        if (index) {
          completeLine();
          line = '';
          overflow = false;
        }
        if (line.length + part.length > 512) overflow = true;
        line += part.slice(0, 512 - line.length);
      }
    }
    stream.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > MAX_LOG_BYTES) stop('log_limit');
      else consume(decoder.write(chunk));
    });
    stream.once('end', () => { consume(decoder.end()); completeLine(); });
    stream.once('error', () => stop('render_failed'));
  }

  return { attach, log, get gpuRenderer() { return gpuRenderer; }, get benchmark() { return benchmark; } };
}

function encoderArgs(video, pcmFile, resultFile) {
  return [
    '-hide_banner', '-loglevel', 'warning', '-nostdin', '-n',
    '-protocol_whitelist', 'pipe', '-f', 'rawvideo', '-pixel_format', 'rgb24', '-video_size', video.size,
    '-framerate', String(video.fps), '-i', 'pipe:0',
    '-protocol_whitelist', 'file', '-f', 's16le', '-ar', String(SAMPLE_RATE), '-ac', '1', '-i', pcmFile,
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'h264_nvenc', '-preset', 'p5',
    '-tune', 'hq', '-rc', 'vbr', '-cq', '19', '-b:v', '45M', '-maxrate', '68M',
    '-bufsize', '90M', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-g', '120', '-bf', '3',
    '-af', 'apad', '-c:a', 'aac', '-b:a', '320k', '-ar', String(SAMPLE_RATE), '-ac', '2',
    '-t', (video.frames / video.fps).toFixed(9), '-fs', String(ENCODER_FILE_LIMIT),
    '-movflags', '+faststart', '-f', 'mp4', resultFile,
  ];
}

function createNativeVideoRunner({
  platform = process.platform,
  spawnProcess = spawn,
  setPriority = os.setPriority,
  systemRoot = process.env.SystemRoot,
  tempRoot = localAbsolutePath(process.env.LOCALAPPDATA) ? path.join(process.env.LOCALAPPDATA, 'Temp') : null,
  stat = fs.stat,
  statfs = fs.statfs,
  shaderStallMs = 60000,
  stopTimeoutMs = 5000,
} = {}) {
  async function hasCapacity(artifactRoot, pcmBytes) {
    const options = { bigint: true };
    const [temporary, artifact, tempSpace] = await Promise.all([
      stat(tempRoot, options), stat(artifactRoot, options), statfs(tempRoot, options),
    ]);
    if (!temporary.isDirectory() || !artifact.isDirectory() || !temporary.dev || !artifact.dev) return false;
    const outputBytes = BigInt(MAX_OUTPUT_BYTES);
    const temporaryBytes = outputBytes + BigInt(pcmBytes);
    const tempFree = tempSpace.bavail * tempSpace.bsize;
    if (temporary.dev === artifact.dev) return tempFree >= temporaryBytes + outputBytes;
    if (tempFree < temporaryBytes) return false;
    const artifactSpace = await statfs(artifactRoot, options);
    return artifactSpace.bavail * artifactSpace.bsize >= outputBytes;
  }

  return async function runNativeVideo({ settings, plan, rendererExecutable, ffmpegExecutable, artifactRoot, output, signal, onProgress } = {}) {
    const video = readPlan(settings, plan);
    let shaderWatch;
    const diagnostics = observeDiagnostics(video?.frames, report => {
      shaderWatch?.refresh();
      onProgress?.(report);
    });
    const result = (code, confirmed = true) => ({
      success: code === null,
      code: code === null ? null : `gl_video_${code}`,
      termination_confirmed: confirmed,
      log_tail: diagnostics.log.slice(),
      gpu_renderer: diagnostics.gpuRenderer,
      benchmark: code === null ? diagnostics.benchmark : null,
    });
    if (!video) return result('plan_invalid');
    if (platform !== 'win32' || !localAbsolutePath(systemRoot) || !tempRoot ||
        !localAbsolutePath(rendererExecutable) || path.win32.basename(rendererExecutable).toLowerCase() !== 'glvideo.exe' ||
        !localAbsolutePath(ffmpegExecutable) || path.win32.extname(ffmpegExecutable).toLowerCase() !== '.exe') return result('native_unavailable');
    if (!output?.write || !output.on || output.destroyed || output.writableEnded) return result('stream_invalid');
    if (signal?.aborted) return result(cancellationCode(signal));

    const lifetime = new AbortController();
    let notifyStop;
    const stopped = new Promise(resolve => { notifyStop = resolve; });
    const children = [];
    const stop = code => {
      if (lifetime.signal.aborted) return;
      lifetime.abort(code);
      for (const { child, closed } of children) {
        if (!closed && child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch { /* Close remains the confirmation. */ }
        }
      }
      notifyStop();
    };
    const cancel = () => stop(cancellationCode(signal));
    const outputFailure = () => stop('stream_error');
    signal?.addEventListener('abort', cancel, { once: true });
    output.on('error', outputFailure);
    output.on('close', outputFailure);
    function launch(executable, args, isRenderer, directory) {
      const system32 = path.win32.join(systemRoot, 'System32');
      const child = spawnProcess(executable, args, {
        shell: false, windowsHide: true, cwd: path.win32.dirname(executable),
        env: { SystemRoot: systemRoot, PATH: system32, TEMP: directory, TMP: directory,
          ...(isRenderer && video.profileId ? { GL_VIDEO_PROFILE_ID: video.profileId } : {}) },
        stdio: ['pipe', isRenderer ? 'pipe' : 'ignore', 'pipe'],
      });
      const state = { child, closed: false, failed: false };
      children.push(state);
      state.ready = new Promise(resolve => {
        child.once('spawn', () => {
          try { setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); }
          catch { stop('native_priority_failed'); }
          resolve();
        });
      });
      state.done = new Promise(resolve => {
        child.once('close', code => {
          state.closed = true;
          state.failed = code !== 0;
          if (code !== 0) stop('render_failed');
          resolve();
        });
      });
      child.on('error', () => stop('render_failed'));
      // These pipes can close before both processes are ready to start piping.
      child.stdin.on('error', () => stop('render_failed'));
      child.stdout?.on('error', () => stop('render_failed'));
      diagnostics.attach(child.stderr, isRenderer, stop);
      return state;
    }

    let directory, pcmFile, resultFile, monitor, confirmed = true;
    const clean = async () => {
      if (!directory) return true;
      // The launcher removes its disposable profile on ordinary exits.
      // A force-killed launcher needs a second, trusted cleanup invocation.
      let profileClean = true;
      if (video.profileId && children[0]?.failed) {
        profileClean = await new Promise(resolve => {
          try {
            const cleanup = spawnProcess(rendererExecutable, ['--cleanup-profile', video.profileId], {
              shell: false, windowsHide: true, cwd: path.win32.dirname(rendererExecutable),
              stdio: 'ignore', timeout: 10000,
              env: { SystemRoot: systemRoot, PATH: path.win32.join(systemRoot, 'System32') },
            });
            cleanup.once('error', () => resolve(false));
            cleanup.once('close', code => resolve(code === 0));
          } catch { resolve(false); }
        });
        if (!profileClean) diagnostics.log.push('AppContainer profile cleanup unconfirmed');
      }
      try {
        for (const file of [pcmFile, resultFile]) {
          if (file) await fs.unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
        }
        await fs.rmdir(directory);
        return profileClean;
      } catch { return false; }
    };

    try {
      const room = await Promise.race([hasCapacity(artifactRoot, video.pcm.length).catch(() => false), stopped]);
      if (!room || lifetime.signal.aborted) return result(lifetime.signal.reason ?? 'native_storage_unavailable');
      directory = await fs.mkdtemp(path.join(tempRoot, 'relay-gl-video-'));
      pcmFile = path.join(directory, 'audio.s16le');
      resultFile = path.join(directory, 'result.mp4');
      await fs.writeFile(pcmFile, video.pcm, { flag: 'wx', mode: 0o600, signal: lifetime.signal });
      if (!lifetime.signal.aborted) {
        if (video.profileId) shaderWatch = setTimeout(() => stop('shader_stalled'), shaderStallMs);
        const renderer = launch(rendererExecutable, video.args, true, directory);
        const encoder = launch(ffmpegExecutable, encoderArgs(video, pcmFile, resultFile), false, directory);
        await Promise.race([Promise.all([renderer.ready, encoder.ready]), stopped]);
        if (!lifetime.signal.aborted) {
          let videoBytes = 0;
          const rawLimit = new Transform({ transform(chunk, encoding, done) {
            videoBytes += chunk.length;
            done(videoBytes > video.rawVideoBytes ? new Error('Invalid RGB frame stream') : null, chunk);
          } });
          monitor = setInterval(() => {
            fs.stat(resultFile).then(stat => {
              if (stat.size > MAX_OUTPUT_BYTES) stop('output_limit');
            }, error => { if (error.code !== 'ENOENT') stop('stream_error'); });
          }, 500);
          const options = { signal: lifetime.signal };
          const feed = pipeline(Readable.from(video.input, { objectMode: false }), renderer.child.stdin, options)
            .catch(() => stop('render_failed'));
          const encode = pipeline(renderer.child.stdout, rawLimit, encoder.child.stdin, options)
            .catch(() => stop('render_failed'));
          await Promise.race([Promise.all([feed, encode, renderer.done, encoder.done]), stopped]);
          clearTimeout(shaderWatch);
          shaderWatch = undefined;
          clearInterval(monitor);
          if (!lifetime.signal.aborted) {
            if (videoBytes !== video.rawVideoBytes) stop('render_failed');
            else if (!diagnostics.gpuRenderer) stop('gpu_unconfirmed');
            else if (!diagnostics.benchmark) stop('native_benchmark_invalid');
            else {
              const file = await fs.open(resultFile, 'r');
              try {
                const stat = await file.stat();
                if (!stat.isFile() || !stat.size) stop('output_empty');
                else if (stat.size >= ENCODER_FILE_LIMIT) stop('output_limit');
                else {
                  let transferred = 0;
                  // Keep the caller's EOF gate while letting its write callbacks pace reads.
                  const sink = new Writable({ write(chunk, encoding, done) {
                    transferred += chunk.length;
                    try { output.write(chunk, done); } catch (error) { done(error); }
                  } });
                  await pipeline(file.createReadStream({ end: stat.size - 1 }), sink, options);
                  if (transferred !== stat.size) stop('stream_error');
                }
              } finally {
                await file.close();
              }
            }
          }
        }
      }
    } catch { stop('native_failed'); }
    finally {
      clearTimeout(shaderWatch);
      shaderWatch = undefined;
      clearInterval(monitor);
      if (children.some(child => !child.closed)) {
        let timer;
        const closed = Promise.all(children.map(child => child.done));
        await Promise.race([closed, new Promise(resolve => { timer = setTimeout(resolve, stopTimeoutMs); })]);
        clearTimeout(timer);
        confirmed = children.every(child => child.closed);
        if (!confirmed) {
          // Keep the private files in place while a native process could still use them.
          void closed.then(clean);
          for (const { child } of children) {
            child.stdin?.destroy();
            child.stdout?.destroy();
            child.stderr?.destroy();
            child.unref();
          }
        }
      }
      if (confirmed && !await clean()) stop('native_cleanup_failed');
      signal?.removeEventListener('abort', cancel);
      output.removeListener('error', outputFailure);
      output.removeListener('close', outputFailure);
    }
    return confirmed ? result(lifetime.signal.reason ?? null) : result('termination_unconfirmed', false);
  };
}

const runNativeVideo = createNativeVideoRunner();
module.exports = { createNativeVideoRunner, runNativeVideo };

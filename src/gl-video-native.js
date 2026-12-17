'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable, Transform, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { StringDecoder } = require('node:string_decoder');
const { normalizeWglOptions } = require('./gl-video-options');

const MAX_OUTPUT_BYTES = 20 * 1024 ** 3;
// FFmpeg can finish a packet and update the MP4 index beyond its -fs threshold.
const ENCODER_FILE_LIMIT = MAX_OUTPUT_BYTES - 64 * 1024 ** 2;
const MAX_LOG_BYTES = 8 * 1024 ** 2;
const FAILURE_LOG_DRAIN_MS = 500;
const SAMPLE_RATE = 48000;
const AAC_SAMPLES_PER_FRAME = 1024;
const MAX_SHADER_BYTES = 128 * 1024;
const PLAN_CHUNK_BYTES = 64 * 1024;
const PLAN_V2_MAGIC = Buffer.from('GLV2');

function localAbsolutePath(value) {
  return typeof value === 'string' && /^[a-z]:[\\/][^:\x00-\x1f]*$/i.test(value);
}

function cancellationCode(signal) {
  return ['timeout', 'stream_error'].includes(signal?.reason) ? signal.reason : 'cancelled';
}

function readVideoSettings(settings) {
  if (!settings) return null;
  const { width, height, fps, duration_sec: seconds } = settings;
  if (!Number.isInteger(width) || width < 2 || width > 3840 || width % 2 ||
      !Number.isInteger(height) || height < 2 || height > 2160 || height % 2 ||
      !Number.isInteger(fps) || fps < 1 || fps > 60 ||
      !Number.isFinite(seconds) || seconds <= 0 || seconds > 600) return null;
  const frames = Math.round(seconds * fps);
  if (!frames) return null;
  const options = { params: settings.params };
  if (!normalizeWglOptions(settings, options, true)) return null;
  const { plan_version: version = 1, video_codec: codec = 'h264', audio_bitrate: bitrate = '320k', audio_copy: audioCopy = false,
    color_primaries: primaries = 'bt709', color_trc: transfer = 'bt709',
    colorspace: matrix = 'bt709', color_range: range = 'tv' } = options;
  const pixels = width * height;
  const custom = Object.hasOwn(settings, 'fragment_shader');
  const post = Object.hasOwn(settings, 'post_fragment_shader');
  if (post && (!custom || version !== 2)) return null;
  const color = version === 2 || ['color_primaries', 'color_trc', 'colorspace', 'color_range']
    .some(field => Object.hasOwn(settings, field)) ? { primaries, transfer, matrix, range } : null;
  return {
    args: [...(custom ? ['--isolated'] : []), ...(version === 2 ? ['--v2'] : []),
      ...[width, height, fps, frames].map(String)],
    version, custom, post, size: `${width}x${height}`, fps, frames, seconds, pixels, rawVideoBytes: frames * pixels * 3,
    codec, bitrate, color, audioCopy,
  };
}

function validBass(buffer) {
  for (let offset = 0; offset < buffer.length; offset += 4) {
    const bass = buffer.readFloatLE(offset);
    if (!Number.isFinite(bass) || bass < 0 || bass > 1) return false;
  }
  return true;
}

function validShader(buffer) {
  if (buffer.readUInt32LE(0) !== buffer.length - 4) return false;
  for (const byte of buffer.subarray(4)) {
    if (byte === 92 || (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13) || byte > 126) return false;
  }
  return true;
}

function validTrailerSize(video, size) {
  const count = video.post ? 2 : video.custom ? 1 : 0;
  return size >= count * 5 && size <= count * (MAX_SHADER_BYTES + 4);
}

function readPlanV1(video, plan) {
  if (!Buffer.isBuffer(plan)) return null;
  const bassEnd = video.frames * 4;
  const textureEnd = bassEnd + video.pixels * 4;
  const pcmBytes = Math.round(video.seconds * SAMPLE_RATE) * 2;
  const pcmEnd = textureEnd + pcmBytes;
  const trailer = plan.subarray(pcmEnd);
  if (!validTrailerSize(video, plan.length - pcmEnd) || !validBass(plan.subarray(0, bassEnd)) ||
      (video.custom && !validShader(trailer))) return null;
  return { pcmBytes, pcmRate: SAMPLE_RATE, channels: 1, pcm: plan.subarray(textureEnd, pcmEnd),
    input: [plan.subarray(0, textureEnd), ...(video.custom ? [trailer] : [])] };
}

async function readPlanBytes(file, offset, length) {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await file.read(buffer, filled, length - filled, offset + filled);
    if (!bytesRead) throw new Error('Incomplete render plan');
    filled += bytesRead;
  }
  return buffer;
}

async function* streamPlanRanges(file, ranges) {
  for (const [start, end] of ranges) {
    for (let offset = start; offset < end; offset += PLAN_CHUNK_BYTES) {
      yield await readPlanBytes(file, offset, Math.min(end - offset, PLAN_CHUNK_BYTES));
    }
  }
}

async function readPlanV2(video, file, size) {
  const info = await file.stat();
  if (!info.isFile() || info.size !== size) return null;
  const header = await readPlanBytes(file, 0, 12);
  const pcmRate = header.readUInt32LE(4);
  const textures = header.readUInt32LE(8);
  if (!header.subarray(0, 4).equals(PLAN_V2_MAGIC) || ![44100, SAMPLE_RATE].includes(pcmRate) ||
      textures < 1 || textures > 8) return null;

  const descriptors = await readPlanBytes(file, header.length, textures * 12);
  let textureBytes = 0;
  for (let offset = 0; offset < descriptors.length; offset += 12) {
    const width = descriptors.readUInt32LE(offset);
    const height = descriptors.readUInt32LE(offset + 4);
    const flags = descriptors.readUInt32LE(offset + 8);
    if (width < 1 || width > 8192 || height < 1 || height > 8192 || flags > 15) return null;
    textureBytes += width * height * 4;
  }
  const bassStart = header.length + descriptors.length;
  const bassEnd = bassStart + video.frames * 4;
  const dataEnd = bassEnd + video.frames * 16 * 4;
  const textureEnd = dataEnd + textureBytes;
  const pcmBytes = Math.round(video.seconds * pcmRate) * 4;
  const pcmEnd = textureEnd + pcmBytes;
  if (!validTrailerSize(video, size - pcmEnd)) return null;
  if (!validBass(await readPlanBytes(file, bassStart, bassEnd - bassStart))) return null;
  for await (const data of streamPlanRanges(file, [[bassEnd, dataEnd]])) {
    for (let offset = 0; offset < data.length; offset += 4) {
      if (!Number.isFinite(data.readFloatLE(offset))) return null;
    }
  }
  if (video.custom) {
    const trailer = await readPlanBytes(file, pcmEnd, size - pcmEnd);
    const end = 4 + trailer.readUInt32LE(0);
    if (end < 5 || end > MAX_SHADER_BYTES + 4 || end > trailer.length || !validShader(trailer.subarray(0, end))) return null;
    const remaining = trailer.length - end;
    if (video.post ? remaining < 5 || remaining > MAX_SHADER_BYTES + 4 || !validShader(trailer.subarray(end)) : remaining !== 0) return null;
  }
  return { pcmBytes, pcmRate, channels: 2, pcm: streamPlanRanges(file, [[textureEnd, pcmEnd]]),
    input: streamPlanRanges(file, [[0, textureEnd], [pcmEnd, size]]) };
}

function observeDiagnostics(frames, onProgress) {
  const log = [];
  const finishers = [];
  let bytes = 0, lastFrame = -1, start = 0, gpuRenderer = null, benchmark = null;

  function append(message) {
    log.push(message);
    if (log.length > 200) log.shift();
  }

  function report(frame) {
    const elapsed = Math.max(performance.now() - start, 1) / 1000;
    try { onProgress?.({ progress: frame / frames, fps: Math.round(frame * 10 / elapsed) / 10, gpu_renderer: gpuRenderer }); }
    catch { /* Reporting cannot interrupt the native worker. */ }
  }

  function attach(stream, renderer, stop) {
    const decoder = new StringDecoder('utf8');
    let line = '', overflow = false, finished = false;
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
      if (clean) append(overflow ? `${clean}…` : clean);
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
    function finish() {
      if (finished) return;
      finished = true;
      consume(decoder.end());
      completeLine();
    }
    finishers.push(finish);
    stream.once('end', finish);
    stream.once('close', finish);
    stream.once('error', () => stop('render_failed'));
  }

  return { attach, append, tail() {
    for (const finish of finishers) finish();
    return log.slice();
  }, get gpuRenderer() { return gpuRenderer; }, get benchmark() { return benchmark; } };
}

function encoderArgs(video, pcmFile, resultFile) {
  const hevc = video.codec === 'hevc';
  const duration = video.frames / video.fps;
  const audioSamples = Math.round(duration * SAMPLE_RATE);
  // Media Foundation can return only its priming packet for a clip no longer than one AAC frame.
  const mediaFoundation = video.version === 2 && video.bitrate === '320k' && audioSamples > AAC_SAMPLES_PER_FRAME;
  const colorArgs = [];
  if (video.color) {
    const { primaries, transfer, matrix, range } = video.color;
    const scale = `scale=in_range=pc:out_range=${range}:out_color_matrix=${matrix === 'bt709' ? 'bt709' : 'bt2020'}`;
    const setparams = `setparams=range=${range}:color_primaries=${primaries}:color_trc=${transfer}:colorspace=${matrix}`;
    colorArgs.push('-vf', `${scale},format=yuv420p,${setparams}`,
      '-color_primaries', primaries, '-color_trc', transfer, '-colorspace', matrix, '-color_range', range);
  }
  // Media Foundation emits complete AAC frames. Limit the final MP4 sample duration to the video timeline.
  const audioCodecArgs = mediaFoundation ? ['-c:a', 'aac_mf', '-bsf:a',
    `setts=duration='min(DURATION,max(1,${audioSamples}-PTS))'`]
    : ['-c:a', 'aac', '-profile:a', 'aac_low'];
  const audioInput = video.audioCopy ? [] : ['-protocol_whitelist', 'file', '-f', 's16le',
    '-ar', String(video.pcmRate), '-ac', String(video.channels), '-i', pcmFile];
  const audioOutput = video.audioCopy ? ['-an'] : ['-af', video.version === 2 ? 'aresample=48000,apad' : 'apad',
    ...audioCodecArgs, '-b:a', video.bitrate, '-ar', String(SAMPLE_RATE), '-ac', '2'];
  return [
    '-hide_banner', '-loglevel', 'warning', '-nostdin', '-n',
    '-protocol_whitelist', 'pipe', '-f', 'rawvideo', '-pixel_format', 'rgb24', '-video_size', video.size,
    '-framerate', String(video.fps), '-i', 'pipe:0',
    ...audioInput, '-map', '0:v:0', ...(video.audioCopy ? [] : ['-map', '1:a:0']),
    '-c:v', hevc ? 'hevc_nvenc' : 'h264_nvenc', '-preset', 'p5',
    '-tune', 'hq', '-rc', 'vbr', '-cq', '19', '-b:v', '45M', '-maxrate', '68M',
    '-bufsize', '90M', '-profile:v', hevc ? 'main' : 'high', ...(hevc ? ['-tag:v', 'hvc1'] : []),
    '-pix_fmt', 'yuv420p', '-g', '120', '-bf', '3', ...colorArgs,
    ...audioOutput,
    '-t', duration.toFixed(9), '-fs', String(ENCODER_FILE_LIMIT),
    '-movflags', '+faststart', ...(video.version === 2 ? ['-movie_timescale', String(SAMPLE_RATE)] : []),
    '-f', 'mp4', resultFile,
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

  return async function runNativeVideo({ settings, plan, rendererExecutable, ffmpegExecutable, artifactRoot, output,
    signal, onProgress, muxAudio } = {}) {
    const video = readVideoSettings(settings);
    let planFile, input;
    try {
      if (video?.version === 2 && typeof plan?.path === 'string' && path.isAbsolute(plan.path) &&
          Number.isSafeInteger(plan.size) && plan.size >= 12) {
        planFile = await fs.open(plan.path, 'r');
        input = await readPlanV2(video, planFile, plan.size);
      } else if (video?.version === 1) {
        input = readPlanV1(video, plan);
      }
    } catch { /* An incomplete or inaccessible plan cannot be handed to the native children. */ }
    let shaderWatch;
    const diagnostics = observeDiagnostics(video?.frames, report => {
      shaderWatch?.refresh();
      onProgress?.(report);
    });
    const result = (code, confirmed = true) => ({
      success: code === null,
      code: code === null ? null : `gl_video_${code}`,
      termination_confirmed: confirmed,
      log_tail: diagnostics.tail(),
      gpu_renderer: diagnostics.gpuRenderer,
      benchmark: code === null ? diagnostics.benchmark : null,
    });
    const reject = async code => {
      await planFile?.close().catch(() => {});
      return result(code);
    };
    if (!input) return reject('plan_invalid');
    if (platform !== 'win32' || !localAbsolutePath(systemRoot) || !tempRoot ||
        !localAbsolutePath(rendererExecutable) || path.win32.basename(rendererExecutable).toLowerCase() !== 'glvideo.exe' ||
        !localAbsolutePath(ffmpegExecutable) || path.win32.extname(ffmpegExecutable).toLowerCase() !== '.exe') return reject('native_unavailable');
    if (!output?.write || !output.on || output.destroyed || output.writableEnded) return reject('stream_invalid');
    if (signal?.aborted) return reject(cancellationCode(signal));
    if (video.audioCopy && typeof muxAudio !== 'function') return reject('audio_copy_unavailable');
    Object.assign(video, input, { profileId: video.custom ? randomUUID() : null });

    const lifetime = new AbortController();
    let notifyStop, failureDrain;
    const stopped = new Promise(resolve => { notifyStop = resolve; });
    const children = [];
    const stop = code => {
      if (lifetime.signal.aborted) return;
      clearTimeout(failureDrain);
      lifetime.abort(code);
      for (const { child, closed } of children) {
        if (!closed && child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch { /* Close remains the confirmation. */ }
        }
      }
      notifyStop();
    };
    const renderFailure = () => {
      if (lifetime.signal.aborted || failureDrain) return;
      // Stdio can close before the exiting worker's independent stderr pipe has drained.
      failureDrain = setTimeout(() => stop('render_failed'), FAILURE_LOG_DRAIN_MS);
    };
    const pipeFailure = error => {
      if (['EPIPE', 'EOF', 'ECONNRESET', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error?.code)) renderFailure();
      else stop('render_failed');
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
        child.once('close', (code, signal) => {
          state.closed = true;
          state.failed = code !== 0;
          if (state.failed && !lifetime.signal.aborted && !child.stderr.readableDidRead) {
            const reason = Number.isInteger(code) ? `exit code ${code} (0x${(code >>> 0).toString(16).padStart(8, '0')})` : signal || 'unknown exit';
            diagnostics.append(`${isRenderer ? 'WGL renderer' : 'FFmpeg'}: ${reason}, no stderr received.`);
          }
          if (code !== 0) renderFailure();
          resolve();
        });
      });
      child.on('error', () => stop('render_failed'));
      // These pipes can close before both processes are ready to start piping.
      child.stdin.on('error', pipeFailure);
      child.stdout?.on('error', pipeFailure);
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
        if (!profileClean) diagnostics.append('AppContainer profile cleanup unconfirmed');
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
      const room = await Promise.race([hasCapacity(artifactRoot, video.audioCopy ? 0 : video.pcmBytes).catch(() => false), stopped]);
      if (!room || lifetime.signal.aborted) return result(lifetime.signal.reason ?? 'native_storage_unavailable');
      directory = await fs.mkdtemp(path.join(tempRoot, 'relay-gl-video-'));
      resultFile = path.join(directory, 'result.mp4');
      if (!video.audioCopy) {
        pcmFile = path.join(directory, 'audio.s16le');
        await fs.writeFile(pcmFile, video.pcm, { flag: 'wx', mode: 0o600, signal: lifetime.signal });
      }
      if (!lifetime.signal.aborted) {
        if (video.profileId) shaderWatch = setTimeout(() => stop('shader_stalled'), shaderStallMs);
        const renderer = launch(rendererExecutable, video.args, true, directory);
        const encoder = launch(ffmpegExecutable, encoderArgs(video, pcmFile, resultFile), false, directory);
        await Promise.race([Promise.all([renderer.ready, encoder.ready]), stopped]);
        if (!lifetime.signal.aborted) {
          let videoBytes = 0;
          const rawLimit = new Transform({ transform(chunk, encoding, done) {
            videoBytes += chunk.length;
            if (videoBytes > video.rawVideoBytes) {
              stop('render_failed');
              return done(new Error('Invalid RGB frame stream'));
            }
            done(null, chunk);
          } });
          monitor = setInterval(() => {
            fs.stat(resultFile).then(stat => {
              if (stat.size > MAX_OUTPUT_BYTES) stop('output_limit');
            }, error => { if (error.code !== 'ENOENT') stop('stream_error'); });
          }, 500);
          const options = { signal: lifetime.signal };
          const feed = pipeline(Readable.from(video.input, { objectMode: false }), renderer.child.stdin, options)
            .catch(pipeFailure);
          const encode = pipeline(renderer.child.stdout, rawLimit, encoder.child.stdin, options)
            .catch(pipeFailure);
          await Promise.race([Promise.all([feed, encode, renderer.done, encoder.done]), stopped]);
          clearTimeout(shaderWatch);
          shaderWatch = undefined;
          clearInterval(monitor);
          if (!lifetime.signal.aborted) {
            if (failureDrain || videoBytes !== video.rawVideoBytes) stop('render_failed');
            else if (!diagnostics.gpuRenderer) stop('gpu_unconfirmed');
            else if (!diagnostics.benchmark) stop('native_benchmark_invalid');
            else {
              const file = await fs.open(resultFile, 'r');
              try {
                const stat = await file.stat();
                if (!stat.isFile() || !stat.size) stop('output_empty');
                else if (stat.size >= ENCODER_FILE_LIMIT) stop('output_limit');
                else if (video.audioCopy) {
                  try { await muxAudio(resultFile, options); }
                  catch { stop('audio_copy_failed'); }
                }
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
      clearTimeout(failureDrain);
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
      await planFile?.close().catch(() => stop('native_cleanup_failed'));
      signal?.removeEventListener('abort', cancel);
      output.removeListener('error', outputFailure);
      output.removeListener('close', outputFailure);
    }
    return confirmed ? result(lifetime.signal.reason ?? null) : result('termination_unconfirmed', false);
  };
}

const runNativeVideo = createNativeVideoRunner();
module.exports = { createNativeVideoRunner, runNativeVideo };

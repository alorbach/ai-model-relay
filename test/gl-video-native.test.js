'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PassThrough, Writable } = require('node:stream');
const test = require('node:test');
const { createNativeVideoRunner } = require('../src/gl-video-native');

const RENDERER = 'C:\\trusted renderer\\GlVideo.exe';
const ENCODER = 'C:\\trusted encoder\\ffmpeg.exe';
const MAX_BYTES = 20n * 1024n ** 3n;
const PCM_BYTES = 48000n * 2n;
const SETTINGS = { width: 2, height: 2, fps: 2, duration_sec: 1 };
const PLAN = Buffer.alloc(2 * 4 + 2 * 2 * 4 + 48000 * 2, 0x5a);
PLAN.writeFloatLE(0.25, 0);
PLAN.writeFloatLE(0.75, 4);
const ARTIFACT = Buffer.from('mock MP4 artifact');

function makeV2Plan({ rate = 44100, shader, frames = 2, seconds = 1 } = {}) {
  const header = Buffer.alloc(36);
  header.write('GLV2');
  for (const [index, value] of [rate, 2, 1, 1, 0, 2, 3, 15].entries()) header.writeUInt32LE(value, 4 + index * 4);
  const bass = Buffer.alloc(frames * 4);
  for (let offset = 0; offset < bass.length; offset += 4) bass.writeFloatLE(0.25, offset);
  const data = Buffer.alloc(frames * 16 * 4);
  data.writeFloatLE(-20.5, 0);
  data.writeFloatLE(42.25, data.length - 4);
  const textures = Buffer.concat([Buffer.alloc(4, 0x43), Buffer.alloc(24, 0xd1)]);
  const rendererInput = Buffer.concat([header, bass, data, textures]);
  const pcm = Buffer.alloc(Math.round(rate * seconds) * 4, 0xec);
  pcm.writeInt16LE(23, 0);
  pcm.writeInt16LE(-79, 2);
  const trailer = Buffer.alloc(shader ? shader.length + 4 : 0);
  if (shader) {
    trailer.writeUInt32LE(shader.length);
    shader.copy(trailer, 4);
  }
  return { bytes: Buffer.concat([rendererInput, pcm, trailer]), rendererInput: Buffer.concat([rendererInput, trailer]), pcm };
}

async function fixture(t, { rendererLogs, encoderLogs, rendererBytes = 24, rendererPipeFailure = false, hold = false, unconfirmed = false,
  stat, statfs = async () => ({ bsize: 1n, bavail: MAX_BYTES * 3n }) } = {}) {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-native-test-'));
  t.after(() => fs.rmdir(tempRoot));
  const calls = [], priorities = [], progress = [], chunks = [];
  const events = new EventEmitter();
  const signal = new AbortController();
  const output = new Writable({ highWaterMark: 1, write(chunk, encoding, done) {
    chunks.push(Buffer.from(chunk));
    setImmediate(done);
  } });
  const spawnProcess = (executable, args, options) => {
    const renderer = executable === RENDERER;
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = renderer ? new PassThrough() : null;
    child.stderr = new PassThrough();
    child.pid = calls.length + 100;
    child.exitCode = null;
    child.signalCode = null;
    child.unref = () => {};
    const input = [];
    const call = { executable, args, options, child, input, kills: [] };
    calls.push(call);
    const close = code => {
      child.exitCode = code;
      child.stderr.end();
      child.stdout?.end();
      child.stdin.destroy();
      setImmediate(() => child.emit('close', code));
    };
    call.close = close;
    child.kill = killSignal => {
      call.kills.push(killSignal);
      if (!(unconfirmed && renderer)) close(null);
    };
    child.stdin.on('data', data => input.push(data));
    if (renderer && rendererPipeFailure) child.stdin.once('data', () => {
      child.stdin.destroy(Object.assign(new Error('renderer closed stdin'), { code: 'EPIPE' }));
      setImmediate(() => {
        if (call.kills.length) return;
        for (const chunk of rendererLogs) child.stderr.write(chunk);
        close(1);
      });
    });
    child.stdin.once('end', async () => {
      if (hold) { events.emit('held'); return; }
      if (renderer) {
        for (const chunk of rendererLogs ?? ['GPU_RENDER', 'ER NVIDIA Fake GPU\r\nPROGRESS 0/2\nPROGRESS 2/2\n', 'BENCHMARK render_ms=3.250 total_ms=5.647\n']) {
          child.stderr.write(chunk);
        }
        child.stdout.write(Buffer.alloc(rendererBytes, 0x3c));
        close(0);
      } else {
        try {
          if (encoderLogs) child.stderr.write(encoderLogs);
          if (!args.includes('-an')) call.pcm = await fs.readFile(args[args.lastIndexOf('-i') + 1]);
          await fs.writeFile(args.at(-1), ARTIFACT);
          close(0);
        } catch { close(1); }
      }
    });
    setImmediate(() => child.emit('spawn'));
    return child;
  };
  const run = createNativeVideoRunner({ platform: 'win32', tempRoot, systemRoot: 'C:\\Windows', spawnProcess, stat, statfs,
    setPriority: (pid, priority) => priorities.push([pid, priority]), stopTimeoutMs: 30 });
  const request = { settings: SETTINGS, plan: PLAN, rendererExecutable: RENDERER, ffmpegExecutable: ENCODER,
    artifactRoot: tempRoot, output, signal: signal.signal, onProgress: update => progress.push(update) };
  return { calls, priorities, progress, chunks, output, events, request, run, signal, tempRoot };
}

test('validates the whole render plan and pins executable paths before starting either process', async t => {
  const job = await fixture(t);
  const invalidPlans = [PLAN.subarray(0, -1), Buffer.concat([PLAN, Buffer.alloc(1)])];
  for (const invalidBass of [NaN, Infinity, -0.5, 1.5]) {
    const invalid = Buffer.from(PLAN);
    invalid.writeFloatLE(invalidBass, 4);
    invalidPlans.push(invalid);
  }
  for (const plan of invalidPlans) assert.equal((await job.run({ ...job.request, plan })).code, 'gl_video_plan_invalid');
  assert.equal((await job.run({ ...job.request, settings: { ...SETTINGS, width: 3 } })).code, 'gl_video_plan_invalid');
  assert.equal((await job.run({ ...job.request, settings: { ...SETTINGS, duration_sec: 601 } })).code, 'gl_video_plan_invalid');
  assert.equal((await job.run({ ...job.request, rendererExecutable: 'GlVideo.exe' })).code, 'gl_video_native_unavailable');
  assert.equal((await job.run({ ...job.request, ffmpegExecutable: '\\untrusted\\ffmpeg.exe' })).code, 'gl_video_native_unavailable');
  assert.equal((await job.run({ ...job.request, ffmpegExecutable: 'C:\\trusted\\binary:ffmpeg.exe' })).code, 'gl_video_native_unavailable');
  assert.deepEqual(job.calls, []);
  assert.deepEqual(await fs.readdir(job.tempRoot), []);
});

test('only the isolated renderer receives the length-prefixed project shader', async t => {
  const job = await fixture(t);
  const settings = { ...SETTINGS, fragment_shader: 'my shader.frag' };
  const shader = Buffer.from('#version 330 core\nout vec4 color; void main(){color=vec4(1);}');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(shader.length);
  const plan = Buffer.concat([PLAN, header, shader]);
  for (const invalid of [PLAN, plan.subarray(0, -1), Buffer.concat([plan, Buffer.alloc(1)]),
    Buffer.concat([plan.subarray(0, -1), Buffer.from([0])])]) {
    assert.equal((await job.run({ ...job.request, settings, plan: invalid })).code, 'gl_video_plan_invalid');
  }
  assert.equal((await job.run({ ...job.request, plan })).code, 'gl_video_plan_invalid');
  assert.equal(job.calls.length, 0);
  assert.equal((await job.run({ ...job.request, settings, plan })).success, true);
  const [renderer, encoder] = job.calls;
  assert.deepEqual(renderer.args, ['--isolated', '2', '2', '2', '2']);
  assert.match(renderer.options.env.GL_VIDEO_PROFILE_ID, /^[a-f0-9-]{36}$/);
  assert.equal(encoder.options.env.GL_VIDEO_PROFILE_ID, undefined);
  assert.deepEqual(Buffer.concat(renderer.input), Buffer.concat([PLAN.subarray(0, 24), header, shader]));
  assert.deepEqual(encoder.pcm, PLAN.subarray(24));
});

test('streams v2 metadata and textures separately from 44.1 kHz stereo PCM and supports extended isolated shaders', async t => {
  const job = await fixture(t);
  const shader = Buffer.alloc(128 * 1024, 0x20);
  const { bytes, rendererInput, pcm } = makeV2Plan({ shader });
  const planPath = path.join(job.tempRoot, 'plan');
  await fs.writeFile(planPath, bytes);
  try {
    const settings = { ...SETTINGS, plan_version: 2, fragment_shader: 'shader.frag',
      video_codec: 'hevc', audio_bitrate: '192k',
      color_primaries: 'bt2020', color_trc: 'iec61966-2-1', colorspace: 'bt2020nc', color_range: 'pc' };
    const result = await job.run({ ...job.request, settings, plan: { path: planPath, size: bytes.length } });
    assert.equal(result.success, true);
    const [renderer, encoder] = job.calls;
    assert.deepEqual(renderer.args, ['--isolated', '--v2', '2', '2', '2', '2']);
    assert.match(renderer.options.env.GL_VIDEO_PROFILE_ID, /^[a-f0-9-]{36}$/);
    assert.deepEqual(Buffer.concat(renderer.input), rendererInput);
    assert.deepEqual(encoder.pcm, pcm);
    assert.deepEqual(encoder.args.slice(17, 26),
      ['-protocol_whitelist', 'file', '-f', 's16le', '-ar', '44100', '-ac', '2', '-i']);
    const arg = name => encoder.args[encoder.args.lastIndexOf(name) + 1];
    assert.equal(arg('-c:v'), 'hevc_nvenc');
    assert.equal(arg('-profile:v'), 'main');
    assert.equal(arg('-tag:v'), 'hvc1');
    assert.equal(arg('-vf'), 'scale=in_range=pc:out_range=pc:out_color_matrix=bt2020,format=yuv420p,' +
      'setparams=range=pc:color_primaries=bt2020:color_trc=iec61966-2-1:colorspace=bt2020nc');
    assert.equal(arg('-color_primaries'), 'bt2020');
    assert.equal(arg('-color_trc'), 'iec61966-2-1');
    assert.equal(arg('-colorspace'), 'bt2020nc');
    assert.equal(arg('-color_range'), 'pc');
    assert.equal(arg('-af'), 'aresample=48000,apad');
    assert.equal(arg('-c:a'), 'aac');
    assert.equal(arg('-profile:a'), 'aac_low');
    assert.equal(arg('-ar'), '48000');
    assert.equal(arg('-ac'), '2');
    assert.equal(arg('-b:a'), '192k');
    assert.equal(arg('-t'), '1.000000000');
    assert.deepEqual(await fs.readFile(planPath), bytes);
    assert.deepEqual(await fs.readdir(job.tempRoot), ['plan']);
  } finally { await fs.unlink(planPath); }
});

test('rejects malformed v2 file plans and encoder settings before spawning', async t => {
  const job = await fixture(t);
  const { bytes } = makeV2Plan();
  const planPath = path.join(job.tempRoot, 'plan');
  const settings = { ...SETTINGS, plan_version: 2 };
  const request = { ...job.request, settings, plan: { path: planPath, size: bytes.length } };
  const variants = [
    altered => { altered[0] |= 0x80; },
    altered => altered.writeUInt32LE(32000, 4),
    altered => altered.writeUInt32LE(0, 8),
    altered => altered.writeUInt32LE(9, 8),
    altered => altered.writeUInt32LE(0, 12),
    altered => altered.writeUInt32LE(8193, 16),
    altered => altered.writeUInt32LE(16, 20),
    altered => altered.writeFloatLE(-1, 36),
    altered => altered.writeFloatLE(Infinity, 44),
  ];
  try {
    for (const mutate of variants) {
      const altered = Buffer.from(bytes);
      mutate(altered);
      await fs.writeFile(planPath, altered);
      assert.equal((await job.run(request)).code, 'gl_video_plan_invalid');
    }
    await fs.writeFile(planPath, bytes.subarray(0, -1));
    assert.equal((await job.run(request)).code, 'gl_video_plan_invalid');
    await fs.writeFile(planPath, bytes);
    for (const invalid of [{ audio_bitrate: '63k' }, { audio_bitrate: '513k' },
      { color_range: 'full' }, { video_codec: 'av1' }, { fragment_shader: 'missing.frag' }]) {
      assert.equal((await job.run({ ...request, settings: { ...settings, ...invalid } })).code, 'gl_video_plan_invalid');
    }
    assert.deepEqual(job.calls, []);
  } finally { await fs.unlink(planPath); }
});

test('defaults v2 to tagged BT.709 TV range with H.264 and 320k stereo AAC', async t => {
  const job = await fixture(t);
  const { bytes, rendererInput, pcm } = makeV2Plan({ rate: 48000 });
  const planPath = path.join(job.tempRoot, 'plan');
  await fs.writeFile(planPath, bytes);
  try {
    const settings = { ...SETTINGS, plan_version: 2 };
    assert.equal((await job.run({ ...job.request, settings, plan: { path: planPath, size: bytes.length } })).success, true);
    const [renderer, encoder] = job.calls;
    const arg = name => encoder.args[encoder.args.lastIndexOf(name) + 1];
    assert.deepEqual(renderer.args, ['--v2', '2', '2', '2', '2']);
    assert.deepEqual(Buffer.concat(renderer.input), rendererInput);
    assert.deepEqual(encoder.pcm, pcm);
    assert.equal(arg('-c:v'), 'h264_nvenc');
    assert.equal(arg('-vf'), 'scale=in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuv420p,' +
      'setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709');
    for (const name of ['-color_primaries', '-color_trc', '-colorspace']) assert.equal(arg(name), 'bt709');
    assert.equal(arg('-color_range'), 'tv');
    assert.equal(arg('-c:a'), 'aac_mf');
    assert.equal(arg('-b:a'), '320k');
    assert.equal(arg('-bsf:a'), "setts=duration='min(DURATION,max(1,48000-PTS))'");
  } finally { await fs.unlink(planPath); }
});

test('keeps AAC audio on v2 renders shorter than one AAC frame', async t => {
  const job = await fixture(t, { rendererLogs: ['GPU_RENDERER NVIDIA Fake GPU\nPROGRESS 1/1\nBENCHMARK render_ms=1 total_ms=2\n'],
    rendererBytes: 12 });
  const settings = { ...SETTINGS, fps: 60, duration_sec: 1 / 60, plan_version: 2 };
  const { bytes } = makeV2Plan({ frames: 1, seconds: settings.duration_sec });
  const planPath = path.join(job.tempRoot, 'plan');
  await fs.writeFile(planPath, bytes);
  try {
    assert.equal((await job.run({ ...job.request, settings, plan: { path: planPath, size: bytes.length } })).success, true);
    const [, encoder] = job.calls;
    const arg = name => encoder.args[encoder.args.lastIndexOf(name) + 1];
    assert.equal(arg('-c:a'), 'aac');
    assert.equal(arg('-profile:a'), 'aac_low');
    assert.equal(arg('-b:a'), '320k');
    assert.equal(arg('-movie_timescale'), '48000');
    assert.equal(arg('-t'), '0.016666667');
  } finally { await fs.unlink(planPath); }
});

test('hands video-only output to the audio-copy muxer and preserves the file until cancellation is confirmed', async t => {
  const job = await fixture(t);
  const { bytes, rendererInput } = makeV2Plan();
  const planPath = path.join(job.tempRoot, 'plan');
  const settings = { ...SETTINGS, plan_version: 2, audio_copy: true, params: { audio_file: 'test.m4a' } };
  await fs.writeFile(planPath, bytes);
  try {
    const request = { ...job.request, settings, plan: { path: planPath, size: bytes.length } };
    assert.equal((await job.run(request)).code, 'gl_video_audio_copy_unavailable');
    const ready = once(job.events, 'mux_ready');
    const running = job.run({ ...request, muxAudio: async (file, { signal }) => {
      const cancelled = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      assert.deepEqual(await fs.readFile(file), ARTIFACT);
      job.events.emit('mux_ready');
      await cancelled;
      assert.deepEqual(await fs.readFile(file), ARTIFACT);
      throw new Error('test cancellation');
    } });
    await ready;
    assert.equal(job.calls.length, 2);
    const [renderer, encoder] = job.calls;
    assert.deepEqual(Buffer.concat(renderer.input), rendererInput);
    assert.equal(encoder.args.includes('-an'), true);
    assert.equal(encoder.args.includes('-c:a'), false);
    assert.equal(encoder.args.filter(arg => arg === '-i').length, 1);
    assert.deepEqual(job.chunks, []);
    job.signal.abort('timeout');
    const result = await running;
    assert.equal(result.code, 'gl_video_timeout');
    assert.deepEqual(await fs.readdir(job.tempRoot), ['plan']);
  } finally { await fs.unlink(planPath); }
});

test('publishes the delegated mux result and bounds errors from a failed mux', async t => {
  const job = await fixture(t);
  const { bytes } = makeV2Plan();
  const planPath = path.join(job.tempRoot, 'plan');
  const settings = { ...SETTINGS, plan_version: 2, audio_copy: true, params: { audio_file: 'test.m4a' } };
  await fs.writeFile(planPath, bytes);
  try {
    const request = { ...job.request, settings, plan: { path: planPath, size: bytes.length } };
    const failed = await job.run({ ...request, muxAudio: async () => { throw new Error('test internal path'); } });
    assert.equal(failed.code, 'gl_video_audio_copy_failed');
    assert.deepEqual(failed.log_tail, []);
    assert.deepEqual(job.chunks, []);
    const muxed = Buffer.from('mock muxed MP4 artifact');
    const succeeded = await job.run({ ...request, muxAudio: async file => {
      assert.deepEqual(await fs.readFile(file), ARTIFACT);
      await new Promise(resolve => job.output.write(muxed, resolve));
    } });
    assert.equal(succeeded.success, true);
    assert.deepEqual(Buffer.concat(job.chunks), muxed);
    assert.deepEqual(await fs.readdir(job.tempRoot), ['plan']);
  } finally { await fs.unlink(planPath); }
});

test('requires free space for both output copies when the artifact and temporary volumes match', async t => {
  let free = MAX_BYTES * 2n + PCM_BYTES - 1n;
  const job = await fixture(t, { statfs: async () => ({ bsize: 1n, bavail: free }) });
  assert.equal((await job.run(job.request)).code, 'gl_video_native_storage_unavailable');
  assert.deepEqual(job.calls, []);
  assert.deepEqual(await fs.readdir(job.tempRoot), []);
  free += 1n;
  assert.equal((await job.run(job.request)).success, true);
});

test('requires space on both volumes when devices differ and rejects unavailable capacity', async t => {
  const artifactRoot = 'E:\\artifacts';
  let tempFree = MAX_BYTES + PCM_BYTES - 1n, artifactFree = MAX_BYTES - 1n;
  const job = await fixture(t, {
    stat: async directory => ({ isDirectory: () => true, dev: directory === artifactRoot ? 2n : 1n }),
    statfs: async directory => {
      if (directory === artifactRoot && artifactFree === null) throw new Error('statfs unavailable');
      return { bsize: 1n, bavail: directory === artifactRoot ? artifactFree : tempFree };
    },
  });
  const request = { ...job.request, artifactRoot };
  assert.equal((await job.run(request)).code, 'gl_video_native_storage_unavailable');
  tempFree += 1n;
  assert.equal((await job.run(request)).code, 'gl_video_native_storage_unavailable');
  artifactFree = null;
  assert.equal((await job.run(request)).code, 'gl_video_native_storage_unavailable');
  assert.deepEqual(job.calls, []);
  artifactFree = MAX_BYTES;
  assert.equal((await job.run(request)).success, true);
});

test('routes only fixed-layout buffers to pinned children and transfers confirmed output with caller-owned EOF', async t => {
  const job = await fixture(t);
  const result = await job.run(job.request);
  assert.deepEqual(result, { success: true, code: null, termination_confirmed: true, log_tail: [],
    gpu_renderer: 'NVIDIA Fake GPU', benchmark: 'render_ms=3.250 total_ms=5.647' });
  assert.deepEqual(job.calls.map(call => call.executable), [RENDERER, ENCODER]);
  const [renderer, encoder] = job.calls;
  assert.deepEqual(renderer.args, ['2', '2', '2', '2']);
  assert.deepEqual(Buffer.concat(renderer.input), PLAN.subarray(0, 24));
  assert.deepEqual(Buffer.concat(encoder.input), Buffer.alloc(24, 0x3c));
  assert.deepEqual(encoder.pcm, PLAN.subarray(24));
  assert.deepEqual(encoder.args.slice(5, 25), ['-protocol_whitelist', 'pipe', '-f', 'rawvideo', '-pixel_format', 'rgb24',
    '-video_size', '2x2', '-framerate', '2', '-i', 'pipe:0', '-protocol_whitelist', 'file', '-f', 's16le', '-ar', '48000', '-ac', '1']);
  assert(encoder.args.includes('h264_nvenc'));
  assert.equal(encoder.args[encoder.args.lastIndexOf('-ac') + 1], '2');
  assert(encoder.args.includes('+faststart'));
  assert.deepEqual(job.priorities, [[100, os.constants.priority.PRIORITY_BELOW_NORMAL], [101, os.constants.priority.PRIORITY_BELOW_NORMAL]]);
  for (const call of job.calls) {
    assert.equal(call.options.shell, false);
    assert.equal(call.options.windowsHide, true);
    assert.equal(call.options.cwd, path.win32.dirname(call.executable));
    assert.deepEqual(Object.keys(call.options.env).sort(), ['PATH', 'SystemRoot', 'TEMP', 'TMP']);
  }
  assert.deepEqual(job.progress.map(update => update.progress), [0, 1]);
  assert.deepEqual(Buffer.concat(job.chunks), ARTIFACT);
  assert.equal(job.output.writableEnded, false);
  assert.deepEqual(await fs.readdir(job.tempRoot), []);
});

test('rejects GPU claims issued by the encoder and caps diagnostic line length', async t => {
  const job = await fixture(t, {
    rendererLogs: ['GPU_RENDERER Microsoft GDI Generic\n', `${'x'.repeat(10000)}\n`],
    encoderLogs: 'GPU_RENDERER NVIDIA Fake GPU\nPROGRESS 2/2\nBENCHMARK render_ms=3 total_ms=5\n',
  });
  const result = await job.run(job.request);
  assert.equal(result.code, 'gl_video_gpu_unconfirmed');
  assert.equal(result.termination_confirmed, true);
  assert.equal(result.gpu_renderer, null);
  assert(result.log_tail.some(line => line.endsWith('…') && line.length === 513));
  assert.deepEqual(job.chunks, []);
  assert.deepEqual(await fs.readdir(job.tempRoot), []);
});

test('short and excess RGB output can never reach the artifact stream', async t => {
  for (const rendererBytes of [23, 25]) {
    const job = await fixture(t, { rendererBytes });
    const result = await job.run(job.request);
    assert.equal(result.code, 'gl_video_render_failed');
    assert.equal(result.termination_confirmed, true);
    assert.deepEqual(job.chunks, []);
  }
});

test('reports the Windows renderer exit status when stderr is empty', async t => {
  const job = await fixture(t, { rendererPipeFailure: true, rendererLogs: [] });
  const result = await job.run(job.request);
  assert.equal(result.code, 'gl_video_render_failed');
  assert.ok(result.log_tail.some(line => line.includes('WGL renderer: exit code 1 (0x00000001)')));
});

test('preserves bounded compiler stderr when the renderer closes stdin first', async t => {
  const diagnostic = Buffer.from('ERROR Could not compile the project fragment shader. 0(4): syntax error in naïve');
  const split = diagnostic.indexOf(0xc3) + 1;
  const job = await fixture(t, { rendererPipeFailure: true, rendererLogs: [
    'old diagnostic\n'.repeat(220), diagnostic.subarray(0, split), diagnostic.subarray(split),
  ] });
  const result = await job.run(job.request);
  assert.equal(result.code, 'gl_video_render_failed');
  assert.equal(result.termination_confirmed, true);
  assert.equal(result.log_tail.length, 200);
  assert.equal(result.log_tail.at(-1), diagnostic.toString());
  assert.deepEqual(job.chunks, []);
  assert.deepEqual(await fs.readdir(job.tempRoot), []);
});

test('cancellation kills both children and waits for close before removing files', async t => {
  const job = await fixture(t, { hold: true });
  const held = once(job.events, 'held');
  const running = job.run(job.request);
  await held;
  job.signal.abort();
  const result = await running;
  assert.equal(result.code, 'gl_video_cancelled');
  assert.equal(result.termination_confirmed, true);
  assert.deepEqual(job.calls.map(call => call.kills), [['SIGKILL'], ['SIGKILL']]);
  assert.deepEqual(await fs.readdir(job.tempRoot), []);
  assert.deepEqual(job.chunks, []);
});

test('a timeout interrupts output transfer even when the caller withholds its write callback', { timeout: 2000 }, async t => {
  const job = await fixture(t);
  const writing = once(job.events, 'writing');
  const output = new Writable({ write() { job.events.emit('writing'); } });
  t.after(() => output.destroy());
  const running = job.run({ ...job.request, output });
  await writing;
  job.signal.abort('timeout');
  const result = await running;
  assert.equal(result.code, 'gl_video_timeout');
  assert.equal(result.termination_confirmed, true);
  assert.deepEqual(job.calls.map(call => call.kills), [[], []]);
  assert.equal(output.destroyed, false);
  assert.deepEqual(await fs.readdir(job.tempRoot), []);
});

test('an unconfirmed close returns quarantine evidence and defers file removal', async t => {
  const job = await fixture(t, { hold: true, unconfirmed: true });
  const held = once(job.events, 'held');
  const running = job.run(job.request);
  await held;
  job.signal.abort();
  const result = await running;
  assert.equal(result.code, 'gl_video_termination_unconfirmed');
  assert.equal(result.termination_confirmed, false);
  assert.equal((await fs.readdir(job.tempRoot)).length, 1);
  const [renderer] = job.calls;
  renderer.close(null);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!(await fs.readdir(job.tempRoot)).length) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Native temporary files were not removed after close');
});

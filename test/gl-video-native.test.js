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

async function fixture(t, { rendererLogs, encoderLogs, rendererBytes = 24, hold = false, unconfirmed = false,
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
          call.pcm = await fs.readFile(args[args.lastIndexOf('-i') + 1]);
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

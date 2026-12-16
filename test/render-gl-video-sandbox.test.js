'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Readable, Writable } = require('node:stream');
const { test } = require('node:test');
const { createGlVideoSandbox, validateGlVideoPayload, MAX_INPUT_BYTES, MAX_OUTPUT_BYTES } = require('../src/render-gl-video-sandbox');

const payload = {
  upload_id: 'fa650caf-e4f4-4af3-b7d7-3dfcb892619b', entrypoint: 'project/main.py',
  params: { colors: ['red', 'green'] }, width: 1920, height: 1080, fps: 30, duration_sec: 1.5,
};
const imageId = `sha256:${'a'.repeat(64)}`;
const archive = Buffer.from('mock ZIP stream');
const video = Buffer.from('mock container artifact');

function fixture(mode, options = {}) {
  const calls = [];
  let runningChild, streamInput, uploadedBytes = 0, removalAttempts = 0;
  let attachStarted;
  const started = new Promise(resolve => { attachStarted = resolve; });
  const executablePath = options.dockerExecutable || process.execPath;
  const runner = createGlVideoSandbox({ enabled: true, imageId, dockerExecutable: executablePath, ...options, spawn(executable, fullArgs, options) {
    assert.equal(executable, executablePath);
    assert.equal(fullArgs[0], '--host');
    assert.equal(options.shell, false);
    assert.equal(options.env.DOCKER_CONFIG, '/nonexistent');
    assert.equal(options.env.DOCKER_HOST, undefined);
    const args = fullArgs.slice(2);
    calls.push(args);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { child.killed = true; return true; };
    const close = (data, code = 0) => {
      child.stdout.end(data);
      child.stderr.end();
      child.emit('close', code);
    };
    setImmediate(async () => {
      switch (args[1]) {
        case 'create':
          if (mode === 'cancel_create') await new Promise(resolve => setTimeout(resolve, 20));
          if (mode === 'interrupted_create') child.emit('error', new Error('test interrupted CLI'));
          else close('b'.repeat(64) + '\n');
          break;
        case 'start': {
          runningChild = child;
          attachStarted();
          const parts = [];
          try {
            for await (const chunk of child.stdin) {
              uploadedBytes += chunk.length;
              if (mode !== 'input_limit') parts.push(chunk);
            }
          } catch (error) {
            if (!child.killed && mode !== 'input_limit') throw error;
            break;
          }
          streamInput = Buffer.concat(parts);
          if (child.killed || mode === 'timeout') break;
          if (mode !== 'no_gpu') {
            child.stderr.write('GPU_REN');
            child.stderr.write('DERER D3D12 (NVIDIA RTX)\nPROGRESS 1/2\nPROGRESS 1/9\n');
            child.stderr.write('BENCHMARK render_ms=20 total_ms=30\n');
            child.stderr.write('PROJECT_BENCHMARK frames=2 render_read_fps=20.00\n');
          }
          child.stderr.write('LOG GPU_RENDERER NVIDIA fake\nPROGRESS 2/2\n');
          child.stderr.write('\u001b[0mrender diagnostic\n');
          if (mode === 'cancel') {
            child.stdout.write(video);
            break;
          }
          if (mode === 'output_limit') {
            const chunk = Buffer.alloc(20 * 1024 ** 2);
            const iterations = MAX_OUTPUT_BYTES / chunk.length + 1;
            for (let index = 0; index < iterations && !child.killed; index++) {
              await new Promise(resolve => child.stdout.write(chunk, resolve));
            }
            if (child.killed) break;
          }
          close(video);
          break;
        }
        case 'inspect':
          close(JSON.stringify({ Running: false, Status: 'exited', ExitCode: 0, OOMKilled: mode === 'oom' }));
          break;
        case 'rm':
          removalAttempts++;
          if (mode === 'quarantine' || mode === 'interrupted_create' || (mode === 'retry_cleanup' && removalAttempts < 2)) close('', 1);
          else close(`${args.at(-1)}\n`);
          break;
        case 'ls':
          if (mode === 'quarantine') close('', 1);
          else if (mode === 'retry_cleanup' && removalAttempts < 2) close('b'.repeat(12) + '\n');
          else close('');
          break;
        default:
          assert.fail(`Unexpected operation ${args[1]}`);
      }
    });
    return child;
  } });
  return { runner, calls, started, get input() { return streamInput; }, get attachKilled() { return runningChild?.killed; }, get uploadedBytes() { return uploadedBytes; } };
}

function normalInput() { return Readable.from([archive]); }

function privateFeed(consume = () => {}) {
  return new Writable({ write(chunk, encoding, done) { consume(chunk); done(); } });
}

test('rejects unsafe settings and requires an enabled, immutable local image', async () => {
  assert.deepEqual(validateGlVideoPayload(payload), { ...payload, output_format: 'mp4', timeout_sec: 3600 });
  for (const invalid of [
    { entrypoint: '/main.py' }, { entrypoint: '../main.py' }, { entrypoint: 'src\\main.py' },
    { entrypoint: 'main.py\x00' }, { args: ['--cap-add', 'ALL'] }, { width: 17 }, { height: 2162 },
    { duration_sec: NaN }, { duration_sec: 7201 }, { fps: 60.5 }, { timeout_sec: 7201 },
    { params: [] }, { params: { value: 'x'.repeat(256 * 1024) } },
  ]) assert.equal(validateGlVideoPayload({ ...payload, ...invalid }), null);
  for (const config of [{ enabled: false }, { imageId: 'tag:latest' }, { dockerExecutable: 'docker' }]) {
    const runner = createGlVideoSandbox({ enabled: true, imageId, dockerExecutable: process.execPath, ...config, spawn: () => assert.fail('Docker must stay disabled') });
    assert.deepEqual(runner.availability(), { operational: false, quarantined: false });
    assert.equal((await runner.runStream(payload, {}, normalInput(), privateFeed())).code, 'gl_video_unavailable');
  }
});

test('WGL isolates Python without GPU access and rejects short plans before native launch', async () => {
  const mock = fixture('success', { backend: 'wgl', platform: 'win32', dockerExecutable: 'C:/bin/docker.exe',
    rendererExecutable: 'C:/bin/GlVideo.exe', ffmpegExecutable: 'C:/bin/ffmpeg.exe' });
  const chunks = [];
  const result = await mock.runner.runStream(payload, {}, normalInput(), privateFeed(chunk => chunks.push(chunk)));
  assert.equal(result.code, 'gl_video_invalid_plan');
  assert.equal(result.termination_confirmed, true);
  assert.equal(chunks.length, 0);
  const create = mock.calls[0];
  assert.equal(create.includes('--gpus'), false);
  assert.ok(create.includes('NVIDIA_VISIBLE_DEVICES=void'));
  assert.ok(create.includes('--prepare-wgl'));
  assert.equal(mock.calls.at(-1)[1], 'ls');
});

test('uses fixed container flags, frames stdin, and reports trusted metadata after cleanup', async () => {
  const mock = fixture('success');
  const chunks = [], progress = [];
  const output = privateFeed(chunk => chunks.push(chunk));
  const result = await mock.runner.runStream(payload, {}, normalInput(), output, value => progress.push(value));
  assert.equal(result.success, true);
  assert.equal(result.termination_confirmed, true);
  assert.equal(result.gpu_renderer, 'D3D12 (NVIDIA RTX)');
  assert.equal(result.benchmark, 'render_ms=20 total_ms=30');
  assert.equal(result.project_benchmark, 'frames=2 render_read_fps=20.00');
  assert.deepEqual(result.log_tail, ['LOG GPU_RENDERER NVIDIA fake', '[0mrender diagnostic']);
  assert.deepEqual(progress.map(value => value.progress), [0, 0.5, 1]);
  assert.ok(progress.every(value => Number.isFinite(value.fps) && value.gpu_renderer === result.gpu_renderer));
  assert.equal(output.writableEnded, false);
  assert.deepEqual(Buffer.concat(chunks), video);
  const jsonSize = Number(mock.input.readBigUInt64BE());
  assert.deepEqual(JSON.parse(mock.input.subarray(8, 8 + jsonSize)), validateGlVideoPayload(payload));
  assert.deepEqual(mock.input.subarray(8 + jsonSize), archive);

  const [create, start, inspect, remove, inventory] = mock.calls;
  for (const [option, value] of Object.entries({ '--network': 'none', '--ipc': 'none', '--gpus': 'all',
    '--pull': 'never', '--cap-drop': 'ALL', '--cpus': '4', '--memory': '32g', '--cpu-shares': '128',
    '--log-driver': 'none', '--security-opt': 'no-new-privileges=true', '--entrypoint': '/usr/bin/nice' })) {
    assert.equal(create[create.indexOf(option) + 1], value, option);
  }
  for (const value of ['--read-only', 'NVIDIA_DRIVER_CAPABILITIES=graphics,video,compute,utility', 'SETUID', 'SETGID', 'KILL',
    '/tmp:rw,nosuid,nodev,noexec,size=20g,mode=1777', imageId, '/opt/gl-video/bootstrap.py']) assert.ok(create.includes(value), value);
  for (const forbidden of ['--volume', '--mount', '--privileged', '--env-file', '--pid']) assert.ok(!create.includes(forbidden));
  assert.deepEqual([start[1], inspect[1], remove[1], inventory[1]], ['start', 'inspect', 'rm', 'ls']);
  assert.equal(remove[2], '--force');
  assert.equal(inventory[4], `name=^/${remove.at(-1)}$`);
});

test('rejects absent GPU evidence and unclean exit, retrying Docker cleanup', async () => {
  for (const [mode, code] of [['no_gpu', 'gl_video_gpu_unconfirmed'], ['oom', 'gl_video_exit_unconfirmed'], ['retry_cleanup', null]]) {
    const mock = fixture(mode);
    const result = await mock.runner.runStream(payload, {}, normalInput(), privateFeed());
    assert.equal(result.code, code);
    assert.equal(result.termination_confirmed, true);
    assert.equal(mock.calls.filter(args => args[1] === 'rm').length, mode === 'retry_cleanup' ? 2 : 1);
  }
});

test('handles cancellation and timeout without waiting for attach to close', async () => {
  for (const mode of ['cancel', 'timeout', 'cancel_create']) {
    const mock = fixture(mode);
    const controller = new AbortController();
    const output = privateFeed();
    const running = mock.runner.runStream({ ...payload, timeout_sec: 1 }, { signal: controller.signal }, normalInput(), output);
    if (mode === 'cancel') { await mock.started; controller.abort(); }
    if (mode === 'cancel_create') controller.abort();
    const result = await running;
    assert.equal(result.code, mode === 'timeout' ? 'gl_video_timeout' : 'gl_video_cancelled');
    assert.equal(result.termination_confirmed, true);
    assert.equal(output.writableEnded, false);
    if (mode !== 'cancel_create') assert.ok(mock.attachKilled);
    else assert.ok(!mock.calls.some(args => args[1] === 'start'));
    assert.equal(mock.calls.at(-1)[1], 'ls');
  }
});

test('cancellation reaches daemon cleanup even when an output consumer stalls', async () => {
  const mock = fixture('success');
  const controller = new AbortController();
  let writeStarted;
  const writing = new Promise(resolve => { writeStarted = resolve; });
  const output = new Writable({ write() { writeStarted(); } });
  const running = mock.runner.runStream(payload, { signal: controller.signal }, normalInput(), output);
  await writing;
  controller.abort();
  const result = await running;
  assert.equal(result.code, 'gl_video_cancelled');
  assert.equal(result.termination_confirmed, true);
  assert.equal(mock.calls.at(-1)[1], 'ls');
  assert.equal(output.writableEnded, false);
  output.destroy();
});

test('quarantines when cleanup or interruption prevents positive termination evidence', async () => {
  for (const mode of ['quarantine', 'interrupted_create']) {
    const mock = fixture(mode);
    const result = await mock.runner.runStream(payload, {}, normalInput(), privateFeed());
    assert.equal(result.code, 'gl_video_termination_unconfirmed');
    assert.equal(result.termination_confirmed, false);
    assert.deepEqual(mock.runner.availability(), { operational: false, quarantined: true });
    assert.equal(mock.calls.filter(args => args[1] === 'rm').length, 3);
    assert.equal((await mock.runner.runStream(payload, {}, normalInput(), privateFeed())).code, 'gl_video_termination_quarantined');
  }
});

test('enforces input and output byte limits before forwarding excess data', async () => {
  const inputCase = fixture('input_limit');
  const chunk = Buffer.alloc(1024 ** 2);
  const largeInput = Readable.from((function* () {
    for (let index = 0; index < MAX_INPUT_BYTES / chunk.length + 1; index++) yield chunk;
  })());
  const inputResult = await inputCase.runner.runStream(payload, {}, largeInput, privateFeed());
  assert.equal(inputResult.code, 'gl_video_input_limit');
  assert.ok(inputCase.uploadedBytes <= MAX_INPUT_BYTES + 256 * 1024 + 8);

  const outputCase = fixture('output_limit');
  let downloadedBytes = 0;
  const output = privateFeed(data => { downloadedBytes += data.length; });
  const outputResult = await outputCase.runner.runStream(payload, {}, normalInput(), output);
  assert.equal(outputResult.code, 'gl_video_output_limit');
  assert.equal(downloadedBytes, MAX_OUTPUT_BYTES);
  assert.equal(output.writableEnded, false);
});

'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PassThrough, Readable, Writable } = require('node:stream');
const { test } = require('node:test');
const { createGlVideoSandbox, validateGlVideoPayload, MAX_INPUT_BYTES, MAX_OUTPUT_BYTES,
  WGL_MAX_INPUT_BYTES } = require('../src/render-gl-video-sandbox');

const payload = {
  upload_id: 'fa650caf-e4f4-4af3-b7d7-3dfcb892619b', entrypoint: 'project/main.py',
  params: { colors: ['red', 'green'] }, width: 1920, height: 1080, fps: 30, duration_sec: 1.5,
};
const imageId = `sha256:${'a'.repeat(64)}`;
const archive = Buffer.from('mock ZIP stream');
const video = Buffer.from('mock container artifact');
const wgl = { backend: 'wgl', platform: 'win32', dockerExecutable: 'C:/bin/docker.exe',
  rendererExecutable: 'C:/bin/GlVideo.exe', ffmpegExecutable: 'C:/bin/ffmpeg.exe' };

function fixture(mode, options = {}) {
  const calls = [];
  let runningChild, streamInput, muxInput, muxName, uploadedBytes = 0, removalAttempts = 0;
  let attachStarted, beginOutput;
  const started = new Promise(resolve => { attachStarted = resolve; });
  const outputStarted = new Promise(resolve => { beginOutput = resolve; });
  const executablePath = options.dockerExecutable || process.execPath;
  const runner = createGlVideoSandbox({ enabled: true, imageId, dockerExecutable: executablePath, ...options, spawn(executable, fullArgs, childOptions) {
    assert.equal(executable, executablePath);
    assert.equal(fullArgs[0], '--host');
    assert.equal(childOptions.shell, false);
    assert.equal(childOptions.env.DOCKER_CONFIG, '/nonexistent');
    assert.equal(childOptions.env.DOCKER_HOST, undefined);
    const args = fullArgs.slice(2);
    calls.push(args);
    if (args.includes('--mux-audio')) muxName = args[args.indexOf('--name') + 1];
    const mux = Boolean(muxName && (args.includes(muxName) || args.includes(`name=^/${muxName}$`)));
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
          if (mode === 'failed_attach_pipe') {
            child.stdin.destroy(Object.assign(new Error('attach closed stdin'), { code: 'EPIPE' }));
            setImmediate(() => {
              if (child.killed) return;
              child.stderr.write('old diagnostic\n'.repeat(215));
              child.stderr.write('LOG GLSL compiler: 0(4): syntax error\nERROR project render failed');
              close('', 1);
            });
            break;
          }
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
          if (mux) {
            muxInput = Buffer.concat(parts);
            if (mode === 'mux_failed') {
              child.stderr.write('ERROR could not copy the audio stream\n');
              close('', 1);
            } else if (mode === 'mux_cancel') {
              child.stdout.write(options.muxOutput ?? video, beginOutput);
            } else close(options.muxOutput ?? video);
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
            child.stdout.write(options.planOutput ?? video, beginOutput);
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
          close(options.planOutput ?? video);
          break;
        }
        case 'inspect':
          close(JSON.stringify({ Running: false, Status: 'exited', ExitCode: 0, OOMKilled: mode === 'oom' }));
          break;
        case 'rm':
          removalAttempts++;
          if (mode === 'quarantine' || (mode === 'mux_quarantine' && mux) || mode === 'interrupted_create' ||
            (mode === 'retry_cleanup' && removalAttempts < 2)) close('', 1);
          else close(`${args.at(-1)}\n`);
          break;
        case 'ls':
          if (mode === 'quarantine' || (mode === 'mux_quarantine' && mux)) close('', 1);
          else if (mode === 'retry_cleanup' && removalAttempts < 2) close('b'.repeat(12) + '\n');
          else close('');
          break;
        default:
          assert.fail(`Unexpected operation ${args[1]}`);
      }
    });
    return child;
  } });
  return { runner, calls, started, outputStarted, get input() { return streamInput; }, get muxInput() { return muxInput; },
    get attachKilled() { return runningChild?.killed; }, get uploadedBytes() { return uploadedBytes; } };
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
  const mock = fixture('success', wgl);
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

test('WGL v2 passes a private plan file including the shader trailer and removes it after native completion', async t => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-v2-sandbox-test-'));
  t.after(() => fs.rmdir(tempRoot));
  const settings = { ...payload, plan_version: 2, width: 2, height: 2, fps: 8, duration_sec: 0.125, fragment_shader: 'scene.frag' };
  const shader = Buffer.from('#version 330 core\n');
  const limit = 12 + 12 + 17 * 4 + 4 + 4 * Math.round(settings.duration_sec * 44100);
  const planOutput = Buffer.alloc(limit + 4 + shader.length);
  planOutput.write('GLV2');
  planOutput.writeUInt32LE(44100, 4);
  planOutput.writeUInt32LE(1, 8);
  planOutput.writeUInt32LE(1, 12);
  planOutput.writeUInt32LE(1, 16);
  planOutput.writeUInt32LE(shader.length, limit);
  shader.copy(planOutput, limit + 4);
  const mock = fixture('success', { ...wgl, tempRoot, allowProjectShaders: true, planOutput });
  const rendered = { success: true, code: null, termination_confirmed: true };
  const compilerError = 'ERROR Could not compile the project fragment shader. 0(4): syntax error';
  const failed = { ...rendered, success: false, code: 'gl_video_render_failed', log_tail: [compilerError] };
  let nativeResult = rendered;
  const nativeCall = t.mock.method(require('../src/gl-video-native'), 'runNativeVideo', async ({ settings: nativeSettings, plan }) => {
    assert.equal(nativeSettings.plan_version, 2);
    assert.equal(path.dirname(path.dirname(plan.path)), tempRoot);
    assert.equal(plan.size, planOutput.length);
    assert.deepEqual(await fs.readFile(plan.path), planOutput);
    assert.equal(mock.calls.at(-1)[1], 'ls');
    return nativeResult;
  });
  assert.deepEqual(await mock.runner.runStream(settings, {}, normalInput(), privateFeed()), rendered);
  nativeResult = failed;
  assert.deepEqual(await mock.runner.runStream(settings, {}, normalInput(), privateFeed()), {
    ...failed, log_tail: ['LOG GPU_RENDERER NVIDIA fake', '[0mrender diagnostic', compilerError],
  });
  assert.equal(nativeCall.mock.callCount(), 2);
  assert.deepEqual(await fs.readdir(tempRoot), []);
});

test('WGL v2 removes the plan directory when attach is cancelled or the plan is short', async t => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-v2-cleanup-test-'));
  t.after(() => fs.rmdir(tempRoot));
  const settings = { ...payload, plan_version: 2 };
  for (const [mode, code] of [['cancel', 'cancelled'], ['success', 'invalid_plan']]) {
    const mock = fixture(mode, { ...wgl, tempRoot });
    const controller = new AbortController();
    const running = mock.runner.runStream(settings, { signal: controller.signal }, normalInput(), privateFeed());
    if (mode === 'cancel') {
      await mock.outputStarted;
      controller.abort();
    }
    assert.equal((await running).code, `gl_video_${code}`);
    assert.deepEqual(await fs.readdir(tempRoot), []);
    assert.equal(mock.calls.at(-1)[1], 'ls');
  }
});

test('WGL v2 checks temporary storage for the full plan before making Docker calls', async t => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-v2-capacity-test-'));
  t.after(() => fs.rmdir(tempRoot));
  const settings = { ...payload, plan_version: 2, width: 2, height: 2, fps: 8, duration_sec: 0.125, fragment_shader: 'scene.frag' };
  const requiredBytes = 12n + 8n * 12n + 17n * 4n + 8n * 4n * 8192n ** 2n + 4n * 6000n + 4n + 128n * 1024n;
  const available = [requiredBytes - 1n, null, requiredBytes];
  const mock = fixture('success', { ...wgl, tempRoot, allowProjectShaders: true, async statfs(root, options) {
    assert.equal(root, tempRoot);
    assert.deepEqual(options, { bigint: true });
    const bytes = available.shift();
    if (bytes === null) throw new Error('test statfs failure');
    return { bavail: bytes, bsize: 1n };
  } });
  for (let attempt = 0; attempt < 2; attempt++) {
    const input = normalInput();
    const result = await mock.runner.runStream(settings, {}, input, privateFeed());
    assert.equal(result.code, 'gl_video_insufficient_capacity');
    assert.equal(result.termination_confirmed, true);
    assert.equal(input.destroyed, true);
    assert.deepEqual(mock.calls, []);
    assert.deepEqual(await fs.readdir(tempRoot), []);
  }
  const result = await mock.runner.runStream(settings, {}, normalInput(), privateFeed());
  assert.equal(result.code, 'gl_video_invalid_plan');
  assert.equal(mock.calls[0][1], 'create');
  assert.deepEqual(await fs.readdir(tempRoot), []);
});

test('WGL audio copy reopens the upload and muxes the encoded video in a fresh CPU-only container', async t => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-audio-mux-test-'));
  const encoded = path.join(tempRoot, 'native.mp4');
  t.after(async () => { await fs.unlink(encoded); await fs.rmdir(tempRoot); });
  const videoOnly = Buffer.from('mock native video-only MP4');
  const copied = Buffer.from('mock muxed MP4 with compressed audio');
  await fs.writeFile(encoded, videoOnly);
  const settings = { ...payload, plan_version: 2, audio_copy: true, width: 2, height: 2, fps: 8,
    duration_sec: 0.125, params: { audio_file: 'music.aac' } };
  const planOutput = Buffer.alloc(12 + 12 + 17 * 4 + 4 + 4 * Math.round(settings.duration_sec * 44100));
  const rendered = { success: true, code: null, termination_confirmed: true };
  const nativeCall = t.mock.method(require('../src/gl-video-native'), 'runNativeVideo', async ({ muxAudio, signal }) => {
    try { await muxAudio(encoded, { signal }); }
    catch { return { ...rendered, success: false, code: signal.aborted ? 'gl_video_cancelled' : 'gl_video_audio_copy_failed' }; }
    return rendered;
  });
  for (const [mode, code] of [['success', null], ['mux_failed', 'gl_video_audio_copy_failed'], ['mux_cancel', 'gl_video_cancelled'],
    ['mux_quarantine', 'gl_video_termination_unconfirmed']]) {
    const mock = fixture(mode, { ...wgl, tempRoot, planOutput, muxOutput: copied });
    const chunks = [];
    const output = privateFeed(chunk => chunks.push(chunk));
    const controller = new AbortController();
    let reopenCount = 0;
    const running = mock.runner.runStream(settings, { signal: controller.signal }, normalInput(), output, undefined,
      { size: archive.length, async open() { reopenCount++; return normalInput(); } });
    if (mode === 'mux_cancel') {
      await mock.outputStarted;
      controller.abort();
    }
    const result = await running;
    assert.equal(result.code, code);
    assert.equal(result.termination_confirmed, mode !== 'mux_quarantine');
    assert.equal(reopenCount, 1);
    assert.equal(output.writableEnded, false);
    assert.deepEqual(Buffer.concat(chunks), mode === 'mux_failed' ? Buffer.alloc(0) : copied);
    const wire = mock.muxInput;
    const jsonLength = Number(wire.readBigUInt64BE());
    const archiveStart = 8 + jsonLength + 8;
    assert.deepEqual(JSON.parse(wire.subarray(8, 8 + jsonLength)), validateGlVideoPayload(settings, true));
    assert.equal(Number(wire.readBigUInt64LE(archiveStart - 8)), archive.length);
    assert.deepEqual(wire.subarray(archiveStart, archiveStart + archive.length), archive);
    assert.deepEqual(wire.subarray(archiveStart + archive.length), videoOnly);
    const [prepare, mux] = mock.calls.filter(args => args[1] === 'create');
    assert.ok(prepare.includes('--prepare-wgl'));
    assert.ok(mux.includes('--mux-audio'));
    assert.ok(mux.includes('NVIDIA_VISIBLE_DEVICES=void'));
    assert.ok(!mux.includes('--gpus'));
    assert.notEqual(prepare[prepare.indexOf('--name') + 1], mux[mux.indexOf('--name') + 1]);
    assert.equal(mock.calls[mock.calls.indexOf(mux) - 1][1], 'ls');
    assert.equal(mock.calls.at(-1)[1], 'ls');
    assert.deepEqual(await fs.readdir(tempRoot), ['native.mp4']);
    if (mode === 'mux_failed') assert.ok(result.log_tail.includes('ERROR could not copy the audio stream'));
    if (mode === 'mux_cancel') assert.equal(mock.attachKilled, true);
    if (mode === 'mux_quarantine') assert.equal(mock.runner.availability().quarantined, true);
  }
  assert.equal(nativeCall.mock.callCount(), 4);
});

test('preserves bounded project stderr when Docker attach closes stdin before reporting failure', { timeout: 2000 }, async () => {
  const mock = fixture('failed_attach_pipe');
  const input = new PassThrough();
  input.write(archive);
  const chunks = [];
  const result = await mock.runner.runStream(payload, {}, input, privateFeed(chunk => chunks.push(chunk)));
  assert.equal(result.code, 'gl_video_render_failed');
  assert.equal(result.termination_confirmed, true);
  assert.equal(result.log_tail.length, 200);
  assert.deepEqual(result.log_tail.slice(-2), ['LOG GLSL compiler: 0(4): syntax error', 'ERROR project render failed']);
  assert.notEqual(mock.attachKilled, true);
  assert.equal(input.destroyed, true);
  assert.deepEqual(chunks, []);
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

  const wglInput = fixture('input_limit', wgl);
  const largeWglInput = Readable.from((function* () {
    for (let index = 0; index < WGL_MAX_INPUT_BYTES / chunk.length + 1; index++) yield chunk;
  })());
  const wglResult = await wglInput.runner.runStream(payload, {}, largeWglInput, privateFeed());
  assert.equal(wglResult.code, 'gl_video_input_limit');
  assert.ok(wglInput.uploadedBytes > MAX_INPUT_BYTES);
  assert.ok(wglInput.uploadedBytes <= WGL_MAX_INPUT_BYTES + 256 * 1024 + 8);

  const outputCase = fixture('output_limit');
  let downloadedBytes = 0;
  const output = privateFeed(data => { downloadedBytes += data.length; });
  const outputResult = await outputCase.runner.runStream(payload, {}, normalInput(), output);
  assert.equal(outputResult.code, 'gl_video_output_limit');
  assert.equal(downloadedBytes, MAX_OUTPUT_BYTES);
  assert.equal(output.writableEnded, false);
});

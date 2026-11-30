'use strict';

// Deterministic CLI doubles only. Passing these tests is not Docker/CUDA evidence.
const assert = require('assert');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough, Readable } = require('stream');
const { spawnSync } = require('child_process');
const path = require('path');
const { createUpscaleVideoSandbox, EXPERIMENT_IMAGE, MAX_INPUT_BYTES } = require('../src/upscale-video-sandbox');
const payload = { upload_id: crypto.randomUUID(), source_mime_type: 'video/x-matroska', scale: 2 };

function harness(mode, timeoutMs = 2000) {
  const calls = [], killed = [];
  let start, create, remove, finishCreate, finishRemove;
  const started = new Promise(resolve => { start = resolve; });
  const creating = new Promise(resolve => { create = resolve; });
  const removing = new Promise(resolve => { remove = resolve; });
  const spawn = (executable, raw) => {
    const args = raw.slice(2);
    calls.push(args);
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdin.resume();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    let closed = false;
    const end = (bytes = '', code = 0) => {
      if (closed) return;
      closed = true; child.stdout.end(bytes); child.stderr.end(); child.emit('close', code);
    };
    child.kill = () => { killed.push(args[1]); setImmediate(() => end('', -1)); return true; };
    setImmediate(() => {
      if (args[1] === 'create') {
        finishCreate = () => end(mode === 'malformed-id' ? 'not-a-container-id' : 'a'.repeat(64));
        create();
        if (!['delayed-create', 'create-timeout'].includes(mode)) finishCreate();
      }
      else if (args[1] === 'start') {
        start();
        if (mode === 'blocked') return;
        if (mode === 'stderr-flood') { child.stderr.write(Buffer.alloc(1024 ** 2 + 1)); return; }
        const complete = () => end(calls[0].includes('-c') ? 'RELAY_UPSCALE_VIDEO_OK' : 'synthetic-video');
        if (child.stdin.readableEnded) complete(); else child.stdin.once('end', complete);
      } else if (args[1] === 'inspect') {
        const state = { Running: false, Status: 'exited', ExitCode: 0, OOMKilled: false };
        if (mode === 'oom') state.OOMKilled = true;
        if (mode === 'running') state.Running = true;
        end(JSON.stringify(state));
      } else if (args[1] === 'rm') {
        finishRemove = () => end(args.at(-1));
        remove();
        if (mode !== 'delayed-remove') finishRemove();
      }
      else if (args[1] === 'ls') end(mode === 'still-present' ? 'a'.repeat(64) : '');
      else throw new Error('Unexpected Docker operation');
    });
    return child;
  };
  const runner = createUpscaleVideoSandbox({ enabled: true, dockerExecutable: process.execPath,
    imageId: EXPERIMENT_IMAGE, timeoutMs, stopGraceMs: 50, spawn });
  const output = () => { const stream = new PassThrough(); stream.resume(); stream.on('error', () => {}); return stream; };
  return { runner, calls, killed, started, creating, removing, output,
    finishCreate: () => finishCreate(), finishRemove: () => finishRemove() };
}

async function main() {
  // Even explicit opt-in cannot revive the old direct-GPU bypass. This starts
  // only the Node guard, with a nonexistent Docker path; no Docker is invoked.
  const legacy = spawnSync(process.execPath, [path.join(__dirname, 'upscale-video-smoke.test.js')], {
    windowsHide: true, timeout: 5000, encoding: 'utf8',
    env: { ...process.env, RELAY_UPSCALE_SMOKE: '1', RELAY_UPSCALE_SMOKE_DOCKER: '' },
  });
  assert.equal(legacy.status, 1);
  assert.match(legacy.stderr, /Direct GPU smoke is disabled/);
  const isolated = spawnSync(process.execPath, [path.join(__dirname, '../scripts/upscale-adversarial-acceptance.js')], {
    windowsHide: true, timeout: 5000, encoding: 'utf8',
  });
  assert.equal(isolated.status, 1);
  assert.match(isolated.stderr, /Isolated GPU acceptance is disabled/);

  for (const mode of ['oom', 'running', 'malformed-id', 'stderr-flood', 'still-present']) {
    const h = harness(mode), output = h.output();
    const result = await h.runner.runStream(payload, {}, Readable.from(['source']), output);
    assert.equal(result.success, false, mode);
    assert.equal(result.termination_confirmed, mode !== 'still-present', mode);
    assert.equal(h.calls.at(-1)[1], 'ls', 'Independently inspect absence after removal');
    if (mode === 'still-present') {
      const before = h.calls.length;
      assert.equal(h.runner.availability().quarantined, true);
      assert.equal((await h.runner.runStream(payload, {}, Readable.from(['x']), output)).termination_confirmed, false);
      assert.equal(h.calls.length, before, 'Quarantine must prevent further starts');
    }
    output.destroy();
  }

  for (const phase of ['producer', 'verifier']) {
    function run(h, signal, output) {
      return phase === 'producer'
        ? h.runner.runStream(payload, { signal }, Readable.from(['source']), output)
        : h.runner.verifyVideo(payload, Readable.from(['source']), Readable.from(['result']), signal, 6);
    }

    // Cancelling during create must account for the daemon mutation before cleanup.
    {
      const h = harness('delayed-create'), controller = new AbortController(), output = h.output();
      const pending = run(h, controller.signal, output);
      await h.creating;
      controller.abort();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(h.killed, []);
      assert.deepEqual(h.calls.map(args => args[1]), ['create']);
      h.finishCreate();
      const result = await pending;
      assert.equal(result.code, 'upscale_cancelled');
      assert.equal(result.termination_confirmed, true);
      assert.deepEqual(h.calls.map(args => args[1]), ['create', 'rm', 'ls']);
      assert.equal(h.calls[1].at(-1), h.calls[0][h.calls[0].indexOf('--name') + 1]);
      output.destroy();
    }

    // An empty inventory and confirmed CLI close cannot rule out late create.
    {
      const h = harness('create-timeout', 25), output = h.output();
      const result = await run(h, undefined, output);
      assert.deepEqual(h.killed, ['create']);
      assert.deepEqual(h.calls.map(args => args[1]), ['create', 'rm', 'ls']);
      assert.equal(result.code, 'upscale_termination_unconfirmed');
      assert.equal(result.termination_confirmed, false);
      assert.equal(h.runner.availability().quarantined, true);
      assert.equal((await run(h, undefined, output)).termination_confirmed, false);
      assert.equal(h.calls.length, 3);
      output.destroy();
    }

    // Cancelling during otherwise successful removal must prevent success.
    {
      const h = harness('delayed-remove'), controller = new AbortController(), output = h.output();
      const pending = run(h, controller.signal, output);
      await h.removing;
      assert.deepEqual(h.calls.map(args => args[1]), ['create', 'start', 'inspect', 'rm']);
      controller.abort();
      h.finishRemove();
      const result = await pending;
      assert.equal(result.code, 'upscale_cancelled');
      assert.equal(result.termination_confirmed, true);
      assert.deepEqual(h.killed, []);
      assert.equal(h.calls.at(-1)[1], 'ls');
      output.destroy();
    }
  }

  // Stream input quotas must work for generators without trusting declared sizes.
  {
    const h = harness('normal'), output = h.output();
    const chunk = Buffer.alloc(1024 ** 2);
    const input = Readable.from((async function* () { for (let i = 0; i <= MAX_INPUT_BYTES / chunk.length; i++) yield chunk; })());
    const result = await h.runner.runStream(payload, {}, input, output);
    assert.equal(result.success, false); assert.equal(result.code, 'upscale_input_error');
    assert.equal(result.termination_confirmed, true); assert.equal(input.destroyed, true);
    output.destroy();
  }

  // A single worker never admits overlapping execution. Abort still cleans up.
  {
    const h = harness('blocked'), controller = new AbortController(), output = h.output();
    const pending = h.runner.runStream(payload, { signal: controller.signal }, Readable.from(['source']), output);
    await h.started;
    const before = h.calls.length;
    assert.equal((await h.runner.runStream(payload, {}, Readable.from(['second']), h.output())).code, 'upscale_busy');
    assert.equal(h.calls.length, before);
    controller.abort();
    const result = await pending;
    assert.equal(result.code, 'upscale_cancelled'); assert.equal(result.termination_confirmed, true);
    assert.equal(h.calls.at(-1)[1], 'ls'); output.destroy();
  }

  // Pre-abort and impossible framing must reject before creating any container.
  {
    const h = harness('normal'), controller = new AbortController(); controller.abort();
    assert.equal((await h.runner.runStream(payload, { signal: controller.signal }, Readable.from(['source']), h.output())).code, 'upscale_cancelled');
    for (const size of [0, -1, MAX_INPUT_BYTES + 1, NaN, 1.5]) {
      const result = await h.runner.verifyVideo(payload, Readable.from(['source']), Readable.from(['result']), undefined, size);
      assert.equal(result.code, 'upscale_verification_payload_invalid');
    }
    assert.equal(h.calls.length, 0);
  }

  // The verifier may not accept its success marker when source framing failed.
  for (const size of [5, 7]) {
    const h = harness('verify-framing');
    const result = await h.runner.verifyVideo(payload, Readable.from(['source']), Readable.from(['result']), undefined, size);
    assert.equal(result.success, false, `source size ${size}`);
    assert.equal(result.termination_confirmed, true);
    assert.equal(h.calls.at(-1)[1], 'ls');
  }
  {
    const h = harness('verify-input-error');
    const source = Readable.from((async function* () { yield Buffer.from('so'); throw new Error('hostile read failure'); })());
    const result = await h.runner.verifyVideo(payload, source, Readable.from(['result']), undefined, 6);
    assert.equal(result.success, false); assert.equal(result.termination_confirmed, true);
  }
  console.log('Video CPU/mock boundary regressions passed; CUDA, hostile decoder and shared-queue acceptance remain unverified.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

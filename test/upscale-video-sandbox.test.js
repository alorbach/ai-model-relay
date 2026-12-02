'use strict';
const assert = require('assert');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough, Readable } = require('stream');
const { createUpscaleVideoSandbox, validateUpscalePayload } = require('../src/upscale-video-sandbox');
const payload = { upload_id: crypto.randomUUID(), source_mime_type: 'video/x-matroska', scale: 2 };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  assert.ok(validateUpscalePayload(payload));
  for (const bad of [{ ...payload, scale: 3 }, { ...payload, scale: '2' }, { ...payload, model: 'arbitrary-model' }, { ...payload, source_mime_type: 'video/mp4' }]) assert.equal(validateUpscalePayload(bad), null);
  for (const bad of [{ ...payload, command: 'evil' }, { ...payload, width: '1920' }, { ...payload, preset: 'libx264' }, { ...payload, duration_seconds: Infinity }, { ...payload, upload_id: '../source' }, { ...payload, source_mime_type: 'application/octet-stream' }]) assert.strictEqual(validateUpscalePayload(bad), null);
  let hostCalls = 0;
  const unavailable = createUpscaleVideoSandbox({ executable: process.execPath, spawn: () => hostCalls++ });
  assert.strictEqual((await unavailable.runStream(payload, {}, Readable.from(['x']), new PassThrough())).success, false);
  assert.strictEqual(hostCalls, 0);
  for (const mode of ['success', 'cancel', 'timeout', 'unconfirmed', 'cli-unconfirmed', 'failed-create', 'failed-create-present', 'create-timeout', 'create-cli-unconfirmed', 'create-signalled', 'output-limit', 'invalid-state']) {
    let started = false, removing = false, settled = false, createArgs, createAttempts = 0;
    const quarantines = ['unconfirmed', 'cli-unconfirmed', 'failed-create-present', 'create-timeout', 'create-cli-unconfirmed', 'create-signalled'].includes(mode);
    const controller = new AbortController();
    const spawn = (exe, raw, opts) => {
      assert.strictEqual(raw[0], '--host'); assert.strictEqual(opts.shell, false);
      assert.strictEqual(opts.env.DOCKER_HOST, undefined); assert.strictEqual(opts.env.HTTP_PROXY, undefined);
      const args = raw.slice(2), child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdin.resume(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => { child.stdout.destroy(); child.stdin.destroy(); if (!['cli-unconfirmed', 'create-cli-unconfirmed'].includes(mode)) setTimeout(() => child.emit('close', -1), 5); return true; };
      setImmediate(() => {
        const end = (bytes, code = 0) => { child.stdout.end(bytes); child.emit('close', code); };
        if (args[1] === 'create') {
          createArgs = args; createAttempts++;
          if (['create-timeout', 'create-cli-unconfirmed'].includes(mode)) return;
          if (mode === 'create-signalled') end('', null);
          else if (mode === 'failed-create-present' || (mode === 'failed-create' && createAttempts === 1)) end('', 1);
          else end('a'.repeat(64));
        } else if (args[1] === 'start') {
          started = true;
          if (['success', 'invalid-state', 'failed-create'].includes(mode)) { if (child.stdin.readableEnded) end('mp4 bytes'); else child.stdin.once('end', () => end('mp4 bytes')); }
          if (mode === 'output-limit') { const chunk = Buffer.alloc(1024 ** 2); for (let i = 0; i < 129; i++) child.stdout.write(chunk); }
        } else if (args[1] === 'inspect') end(JSON.stringify({ Running: false, Status: 'exited', ExitCode: mode === 'invalid-state' ? 1 : 0, OOMKilled: false }));
        else if (args[1] === 'rm') { removing = true; setTimeout(() => end(mode === 'unconfirmed' ? '' : args.at(-1), mode === 'unconfirmed' ? 1 : 0), 20); }
        else if (args[1] === 'ls') end(mode === 'failed-create-present' ? 'a'.repeat(64) : '', mode === 'unconfirmed' ? 1 : 0);
        else throw new Error('unexpected command');
      });
      return child;
    };
    const runner = createUpscaleVideoSandbox({ dockerExecutable: process.execPath, enabled: true, imageId: require('../src/upscale-video-sandbox').EXPERIMENT_IMAGE, timeoutMs: 50, stopGraceMs: 20, spawn });
    assert.strictEqual(runner.availability().operational, false);
    assert.strictEqual(runner.availability().content_verification_available, true);
    assert.strictEqual(runner.availability().user_configured_host_mounts, false);
    assert.strictEqual(runner.availability().nvidia_driver_injection, true);
    assert.strictEqual(runner.availability().network, 'none_with_loopback');
    assert.strictEqual(Object.hasOwn(runner.availability(), 'host_mounts'), false);
    const output = new PassThrough(); output.resume(); output.on('error', () => {});
    const pending = runner.runStream(payload, { signal: controller.signal }, Readable.from(['source']), output).then(result => { settled = true; return result; });
    if (mode === 'cancel') { while (!started) await wait(1); controller.abort(); }
    while (!removing) await wait(1);
    assert.strictEqual(settled, false, 'Daemon cleanup must finish before releasing the lane.');
    const result = await pending;
    assert.strictEqual(result.success, mode === 'success', mode);
    assert.strictEqual(result.termination_confirmed, !quarantines, mode);
    if (mode === 'success') { assert.strictEqual(result.content_verified, false); assert.strictEqual(result.publication_approved, false); }
    for (const arg of ['--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--memory', '3g', '--memory-swap', '--pids-limit', '--pull', 'never', '--gpus', 'device=0', 'NVIDIA_DRIVER_CAPABILITIES=compute,utility']) assert.ok(createArgs.includes(arg), arg);
    for (const arg of ['--volume', '--mount', '--privileged', '--device', '--env-file']) assert.ok(!createArgs.includes(arg), arg);
    assert.strictEqual(runner.availability().quarantined, quarantines, mode);
    if (quarantines) {
      assert.strictEqual((await runner.runStream(payload, {}, Readable.from(['x']), output)).termination_confirmed, false);
    }
    if (mode === 'failed-create') {
      assert.strictEqual(result.code, 'upscale_sandbox_failed');
      assert.strictEqual(started, false);
      assert.strictEqual(runner.availability().execution_configured, true);
      assert.strictEqual((await runner.runStream(payload, {}, Readable.from(['source']), output)).success, true);
      assert.strictEqual(createAttempts, 2);
    }
    if (mode === 'cancel') assert.strictEqual(result.code, 'upscale_cancelled');
    if (mode === 'timeout') assert.strictEqual(result.code, 'upscale_timeout');
    if (mode === 'output-limit') assert.strictEqual(result.code, 'upscale_output_limit');
    output.destroy();
  }
  for (const mode of ['valid', 'invalid', 'bad-state', 'cancel', 'quarantine', 'create-failed']) {
    const controller = new AbortController();
    let verifierCreated = false, verifierStarted = false;
    const spawn = (exe, raw) => {
      const args = raw.slice(2), child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdin.resume(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => { child.stdout.destroy(); child.stdin.destroy(); setImmediate(() => child.emit('close', -1)); };
      setImmediate(() => {
        const end = (bytes, code = 0) => { child.stdout.end(bytes); child.emit('close', code); };
        if (args[1] === 'create') {
          verifierCreated = true;
          for (const token of ['runc', 'NVIDIA_VISIBLE_DEVICES=void', '--read-only', 'none', 'ALL', '-c']) assert.ok(args.includes(token), token);
          for (const token of ['--gpus', '--mount', '--volume', '--privileged']) assert.ok(!args.includes(token));
          if (mode === 'create-failed') end('', 1);
          else end('a'.repeat(64));
        } else if (args[1] === 'start') {
          verifierStarted = true;
          if (mode === 'cancel') controller.abort();
          else if (child.stdin.readableEnded) end(mode === 'invalid' ? 'garbage' : 'RELAY_UPSCALE_VIDEO_OK');
          else child.stdin.once('end', () => end(mode === 'invalid' ? 'garbage' : 'RELAY_UPSCALE_VIDEO_OK'));
        } else if (args[1] === 'inspect') end(JSON.stringify({ Running: false, Status: 'exited', ExitCode: mode === 'bad-state' ? 1 : 0, OOMKilled: false }));
        else if (args[1] === 'rm') end(mode === 'quarantine' ? '' : args.at(-1), mode === 'quarantine' ? 1 : 0);
        else if (args[1] === 'ls') end('', mode === 'quarantine' ? 1 : 0);
      });
      return child;
    };
    const runner = createUpscaleVideoSandbox({ dockerExecutable: process.execPath, enabled: true, imageId: require('../src/upscale-video-sandbox').EXPERIMENT_IMAGE, spawn, stopGraceMs: 20 });
    const result = await runner.verifyVideo(payload, Readable.from(['source']), Readable.from(['result']), controller.signal, 6);
    assert.strictEqual(verifierCreated, true);
    assert.strictEqual(verifierStarted, mode !== 'create-failed');
    assert.strictEqual(result.success, mode === 'valid', mode);
    assert.strictEqual(result.termination_confirmed, mode !== 'quarantine', mode);
    assert.strictEqual(runner.availability().quarantined, mode === 'quarantine', mode);
    if (mode === 'valid') { assert.strictEqual(result.content_verified, true); assert.strictEqual(result.publication_approved, false); }
  }
  console.log('Upscale sandbox validation, isolation, lifecycle, quotas and quarantine passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

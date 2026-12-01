'use strict';
const assert = require('assert');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { Readable, PassThrough } = require('stream');
const { createBlenderSandbox } = require('../src/render-blender-sandbox');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  for (const mode of ['cancel', 'timeout', 'unconfirmed', 'success']) {
    const controller = new AbortController();
    const progress = [];
    let started = false, removed = false, removalPending = false;
    const spawn = (exe, args) => {
      args = args.slice(2);
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdin.resume();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => { child.stdout.destroy(); child.stdin.destroy(); return true; }; // Simulate a CLI which never closes after kill.
      setImmediate(() => {
        const finish = bytes => { child.stdout.end(bytes); child.emit('close', 0); };
        if (args[1] === 'create') finish('a'.repeat(64));
        else if (args[1] === 'start') {
          started = true;
          if (mode === 'success') {
            child.stderr.write('Blender log: relay-blender-render-v1 start\nrelay-blender-render-v1 frame 1 5 5\nrelay-blender-re');
            child.stderr.write('nder-v1 start\r\nrelay-blender-render-v1 frame 2 6 6\n');
            child.stderr.write('x'.repeat(65) + 'relay-blender-render-v1 frame 1 5 5\n');
            child.stderr.write('relay-blender-render-v1 frame 1 5 5\nrelay-blender-render-v1 frame 1 6 1\n');
            child.stderr.end('relay-blender-render-v1 frame 2 6 2\nrelay-blender-render-v1 frame 2 12 4\nrelay-blender-render-v1 frame 3 13 1\n');
            finish(Buffer.from('opaque attachment bytes'));
          }
        } else if (args[1] === 'inspect') finish(JSON.stringify({ Running: false, Status: 'exited', ExitCode: 0, OOMKilled: false }));
        else if (args[1] === 'rm') {
          removalPending = true;
          setTimeout(() => { removed = mode !== 'unconfirmed'; if (removed) finish(args.at(-1)); else { child.stdout.end(); child.emit('close', 1); } }, 30);
        } else if (args[1] === 'ls') { child.stdout.end(); child.emit('close', 1); }
        else throw new Error('Unexpected operation');
      });
      return child;
    };
    const runner = createBlenderSandbox({ labTrustedPythonOnly: true, dockerExecutable: process.execPath, imageId: 'sha256:' + 'a'.repeat(64), streamTimeoutMs: mode === 'cancel' ? 500 : 30, spawn });
    const output = new PassThrough(); output.on('data', () => {}); output.on('error', () => {});
    const settings = { upload_id: crypto.randomUUID(), input_type: 'python', frame_start: 10, frame_end: 13, frame_step: 2, width: 1080, height: 1920 };
    let settled = false;
    const pending = runner.runStream(settings, { signal: controller.signal }, Readable.from([Buffer.alloc(8), Buffer.from('pass')]), output,
      mode === 'timeout' ? { timeout_ms: 1800000 } : {}, (frames, stats) => progress.push({ frames, ...stats })).then(result => { settled = true; return result; });
    while (!started) await wait(1);
    if (mode === 'cancel') controller.abort();
    while (!removalPending) await wait(1);
    assert.strictEqual(settled, false, 'Runner must hold its GPU reservation during daemon removal');
    const result = await pending;
    assert.strictEqual(result.success, mode === 'success', mode);
    assert.strictEqual(result.termination_confirmed, mode !== 'unconfirmed', mode);
    assert.strictEqual(removed, mode !== 'unconfirmed');
    if (mode === 'success') {
      const { started_at } = progress[0];
      assert.strictEqual(new Date(started_at).toISOString(), started_at);
      assert.deepStrictEqual(progress, [
        { frames: 0, started_at, ended_at: null, elapsed_seconds: 0, seconds_per_frame: null },
        { frames: 1, started_at, ended_at: null, elapsed_seconds: 0.005, seconds_per_frame: 0.005 },
        { frames: 2, started_at, ended_at: new Date(Date.parse(started_at) + 12).toISOString(), elapsed_seconds: 0.012, seconds_per_frame: 0.005 },
      ]);
    }
    if (mode === 'cancel') assert.strictEqual(result.code, 'blender_cancelled');
    if (mode === 'timeout') assert.strictEqual(result.code, 'blender_timeout');
    if (mode === 'unconfirmed') {
      assert.strictEqual(runner.availability().quarantined, true);
      assert.strictEqual((await runner.runStream(settings, {}, Readable.from(['pass']), new PassThrough())).termination_confirmed, false);
    }
    output.destroy();
  }
  for (const absent of [true, false]) {
    let inventoryChecked = false;
    const spawn = (exe, args) => {
      args = args.slice(2);
      const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
      setImmediate(() => {
        assert.ok(['create', 'rm', 'ls'].includes(args[1]));
        if (args[1] === 'ls') {
          inventoryChecked = true;
          assert.match(args[args.indexOf('--filter') + 1], /^name=\^\/relay-blender-[a-f0-9-]{36}\$$/);
          child.stdout.end(); child.emit('close', absent ? 0 : 1);
        } else { child.stdout.end(); child.emit('close', 1); }
      });
      return child;
    };
    const runner = createBlenderSandbox({ labTrustedPythonOnly: true, dockerExecutable: process.execPath, imageId: 'sha256:' + 'a'.repeat(64), spawn });
    const input = Readable.from(['pass']), output = new PassThrough(); output.resume();
    const result = await runner.runStream({ upload_id: crypto.randomUUID(), input_type: 'python' }, {}, input, output);
    assert.strictEqual(inventoryChecked, true);
    assert.strictEqual(result.success, false); assert.strictEqual(result.termination_confirmed, absent);
    assert.strictEqual(runner.availability().quarantined, !absent);
    output.destroy();
  }
  {
    let verifierCreated = false;
    const spawn = (exe, args) => {
      args = args.slice(2);
      const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdin.resume(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
      setImmediate(() => {
        const end = bytes => { child.stdout.end(bytes); child.emit('close', 0); };
        if (args[1] === 'create') {
          verifierCreated = true;
          for (const token of ['runc', 'NVIDIA_VISIBLE_DEVICES=void', '--read-only', 'none', 'ALL', '--memory', '1g', '--pids-limit', '64', '/opt/relay/verify-video.py']) assert.ok(args.includes(token), token);
          for (const token of ['--gpus', '--mount', '--volume', '--privileged']) assert.ok(!args.includes(token));
          end('a'.repeat(64));
        } else if (args[1] === 'start') { if (child.stdin.readableEnded) end('RELAY_VIDEO_OK\n'); else child.stdin.once('end', () => end('RELAY_VIDEO_OK\n')); }
        else if (args[1] === 'inspect') end(JSON.stringify({ Running: false, Status: 'exited', ExitCode: 0, OOMKilled: false }));
        else if (args[1] === 'rm') end(args.at(-1));
        else throw new Error('Unexpected verifier operation');
      });
      return child;
    };
    const runner = createBlenderSandbox({ labTrustedPythonOnly: true, dockerExecutable: process.execPath, imageId: 'sha256:' + 'a'.repeat(64), spawn });
    const result = await runner.verifyVideo({ frame_start: 1, frame_end: 1, frame_step: 1, width: 64, height: 64, fps: 30 }, Readable.from(['mock video']));
    assert.strictEqual(verifierCreated, true); assert.strictEqual(result.success, true); assert.strictEqual(result.termination_confirmed, true);
  }
  console.log('Streaming sandbox cancellation/timeout, nonclosing attach CLI, daemon-removal barrier, success and quarantine passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

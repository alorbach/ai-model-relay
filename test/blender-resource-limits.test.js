'use strict';
const assert = require('assert');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { Readable, PassThrough } = require('stream');
const fs = require('fs');
const { createBlenderSandbox, validateStreamSettings } = require('../src/render-blender-sandbox');
(async () => {
  const creates = [];
  const spawn = (exe, args) => {
    args = args.slice(2);
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdin.resume(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
    setImmediate(() => {
      let text = '';
      if (args[1] === 'create') { creates.push(args); text = 'a'.repeat(64); }
      if (args[1] === 'start') text = creates.at(-1).includes('/opt/relay/verify-video.py') ? 'RELAY_VIDEO_OK' : 'opaque artifact';
      if (args[1] === 'inspect') text = JSON.stringify({ Running: false, Status: 'exited', ExitCode: 0, OOMKilled: false });
      if (args[1] === 'rm') text = args.at(-1);
      child.stdout.end(text); child.emit('close', 0);
    });
    return child;
  };
  const runner = createBlenderSandbox({ labTrustedPythonOnly: true, dockerExecutable: process.execPath, imageId: 'sha256:' + 'a'.repeat(64), spawn });
  const payload = { upload_id: crypto.randomUUID(), input_type: 'blend' };
  const output = new PassThrough(); output.resume();
  const limits = { cpu_limit: 0.75, cpu_threads: 3, cpu_shares: 64, nice: 15, gpu_frame_pause_ms: 500, timeout_ms: 86400000, max_frames: 3600, max_input_bytes: 8 * 1024 ** 3, memory_bytes: 16 * 1024 ** 3, max_output_bytes: 40 * 1024 ** 3 };
  const pending = runner.runStream(payload, {}, Readable.from(['fixture']), output, limits);
  limits.cpu_limit = 8; // The in-flight snapshot must not change.
  assert.strictEqual((await pending).success, true);
  const args = creates[0], after = key => args[args.indexOf(key) + 1];
  assert.strictEqual(after('--cpus'), '0.75'); assert.strictEqual(after('--cpu-shares'), '64');
  assert.strictEqual(after('--memory'), String(16 * 1024 ** 3));
  assert.ok(args.includes('RELAY_MAX_INPUT_BYTES=' + 8 * 1024 ** 3));
  assert.ok(args.includes('RELAY_GPU_FRAME_PAUSE_MS=500'));
  assert.match(args.at(-1), /nice -n 15 .*blender --threads 3/);
  assert.ok(args.includes('fsize=8589934592:8589934592'));
  assert.ok(args.includes('/tmp:rw,nosuid,nodev,noexec,size=9126805504,mode=1777'));
  for (const forbidden of ['--mount', '--volume', '--privileged']) assert.ok(!args.includes(forbidden));
  assert.strictEqual(after('--network'), 'none');
  assert.strictEqual(validateStreamSettings({ ...payload, frame_end: 301 }), null);
  assert.ok(validateStreamSettings({ ...payload, frame_end: 3600 }, { max_frames: 3600 }));
  assert.strictEqual(validateStreamSettings({ ...payload, frame_end: 3601 }, { max_frames: 3600 }), null);
  for (const bad of [{ cpu_limit: 0.3 }, { nice: -1 }, { cpu_shares: '64' }, { gpu_frame_pause_ms: 10001 }, { memory_bytes: 5 * 1024 ** 3, max_input_bytes: 8 * 1024 ** 3 }]) {
    assert.strictEqual((await runner.runStream(payload, {}, Readable.from([]), output, bad)).code, 'blender_operator_configuration_required');
  }
  assert.strictEqual((await runner.verifyVideo({}, Readable.from(['fixture']), undefined, { cpu_limit: 1, nice: 15 })).success, true);
  const verifier = creates.at(-1);
  assert.ok(verifier.includes('/usr/bin/nice')); assert.ok(verifier.includes('15')); assert.ok(!verifier.includes('--gpus')); assert.ok(verifier.includes('NVIDIA_VISIBLE_DEVICES=void'));
  const worker = fs.readFileSync(require.resolve('../sandbox/blender/stream-bootstrap.py'), 'utf8');
  assert.match(worker, /if count:\s+#.*\s+time\.sleep/);
  assert.match(worker, /'-threads', os\.environ\.get\('RELAY_CPU_THREADS'/);
  output.destroy();
  console.log('Blender resource snapshots, CPU/GPU scheduling arguments, large-input isolation and invalid-limit rejection passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

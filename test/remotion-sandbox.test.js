'use strict';
const assert = require('assert');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough, Readable, Writable } = require('stream');
const { createRemotionSandbox, validateGpu, validateRemotionSettings } = require('../src/render-remotion-sandbox');
const { assertHardware } = require('../sandbox/remotion/gpu.cjs');
const payload = { upload_id: crypto.randomUUID(), composition_id: 'Test', width: 64, height: 64, frames: 3 };
const gpu = { webgl: true, webgl2: true, readback: true, renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060, OpenGL)', feature_status: 'enabled' };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function fakeDocker(mode, operations) {
  return (exe, args, options) => {
    assert.strictEqual(options.shell, false);
    assert.strictEqual(options.env.DOCKER_HOST, undefined);
    assert.strictEqual(options.env.HTTPS_PROXY, undefined);
    args = args.slice(2); operations.push(args);
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdin.resume(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => {
      child.stdout.destroy(); child.stdin.destroy();
      if (mode !== 'cli-unconfirmed') setImmediate(() => child.emit('close', -1));
      return true;
    };
    setImmediate(() => {
      const finish = (data = '', code = 0) => { child.stdout.end(data); child.emit('close', code); };
      if (args[1] === 'create') {
        for (const token of ['--network', 'none', '--read-only', '--cap-drop', 'ALL', '--user', '10001:10001', '--gpus', 'device=0', '--memory-swap', '--tmpfs', '--pull', 'never']) assert.ok(args.includes(token), token);
        for (const token of ['--mount', '--volume', '--privileged', '--publish']) assert.ok(!args.includes(token), token);
        finish('a'.repeat(64), mode === 'create-fail' ? 1 : 0);
      } else if (args[1] === 'start') {
        if (mode === 'timeout' || mode === 'cancel' || mode === 'unconfirmed' || mode === 'cli-unconfirmed') return;
        const isProbe = operations.find(item => item[1] === 'create').includes('RELAY_REMOTION_MODE=probe');
        const data = isProbe ? JSON.stringify(mode === 'software' ? { ...gpu, renderer: 'ANGLE (SwiftShader Device)' } : gpu) : Buffer.alloc(256, 1);
        if (isProbe || child.stdin.readableEnded) finish(data);
        else child.stdin.once('end', () => finish(data));
      } else if (args[1] === 'inspect') finish(JSON.stringify({ Running: false, Status: 'exited', ExitCode: 0, OOMKilled: mode === 'oom' }));
      else if (args[1] === 'rm') setTimeout(() => finish(mode === 'unconfirmed' ? '' : args.at(-1), mode === 'unconfirmed' ? 1 : 0), 15);
      else if (args[1] === 'ls') finish('', mode === 'unconfirmed' ? 1 : 0);
      else assert.fail(`Unexpected Docker operation: ${args[1]}`);
    });
    return child;
  };
}
(async () => {
  assert.ok(validateRemotionSettings(payload));
  for (const change of [{ upload_id: '../x' }, { composition_id: '../x' }, { codec: 'vp8' }, { concurrency: 3 }, { width: 65 }, { frames: 3601 }, { props: { n: Infinity } }, { props: { x: undefined } }, { props: JSON.parse('{"__proto__":1}') }, { props: { x: 'a'.repeat(20000) } }, { entryPoint: '/etc/passwd' }]) assert.strictEqual(validateRemotionSettings({ ...payload, ...change }), null);
  const getter = {}; Object.defineProperty(getter, 'secret', { enumerable: true, get() { assert.fail('getter must not run'); } });
  assert.strictEqual(validateRemotionSettings({ ...payload, props: getter }), null);
  assert.ok(validateGpu(gpu)); assert.deepStrictEqual(assertHardware(gpu), gpu);
  for (const change of [{ renderer: 'ANGLE (SwiftShader NVIDIA)' }, { renderer: 'ANGLE (llvmpipe NVIDIA)' }, { renderer: 'NVIDIA OpenGL' }, { readback: false }, { feature_status: 'disabled_software' }, { webgl2: false }]) {
    assert.strictEqual(validateGpu({ ...gpu, ...change }), false); assert.throws(() => assertHardware({ ...gpu, ...change }));
  }
  for (const mode of ['probe', 'software', 'success', 'timeout', 'cancel', 'unconfirmed', 'cli-unconfirmed', 'create-fail', 'oom', 'blocked-output']) {
    const operations = [], controller = new AbortController();
    const runner = createRemotionSandbox({ enabled: true, dockerExecutable: process.execPath, imageId: 'sha256:' + 'a'.repeat(64), timeoutMs: mode === 'blocked-output' ? 1000 : 50, streamDrainMs: 20, stopGraceMs: 30, spawn: fakeDocker(mode, operations) });
    assert.strictEqual(runner.availability().operational, false);
    assert.strictEqual(runner.availability().gpu_webgl, 'unvalidated');
    const output = mode === 'blocked-output' ? new Writable({ write(chunk, encoding, callback) { /* Deliberately never acknowledge the write. */ } }) : new PassThrough();
    output.resume?.();
    let settled = false;
    const promise = (['probe', 'software'].includes(mode) ? runner.probeGpu() : runner.runOfflineDevelopmentStream(payload, { signal: controller.signal }, Readable.from(['zip']), output)).then(value => { settled = true; return value; });
    while (!operations.some(args => args[1] === (mode === 'create-fail' ? 'rm' : 'start'))) await wait(1);
    if (mode === 'cancel') controller.abort();
    assert.strictEqual((await runner.probeGpu()).code, 'remotion_busy');
    while (!operations.some(args => args[1] === 'rm')) await wait(1);
    assert.strictEqual(settled, false, 'The lane stays reserved during daemon cleanup');
    let watchdog;
    const result = await Promise.race([promise, new Promise((resolve, reject) => { watchdog = setTimeout(() => reject(new Error(`Hung lifecycle for ${mode}`)), 1000); })]).finally(() => clearTimeout(watchdog));
    assert.strictEqual(result.success, ['probe', 'success'].includes(mode), mode);
    const quarantined = ['unconfirmed', 'cli-unconfirmed', 'blocked-output'].includes(mode);
    assert.strictEqual(result.termination_confirmed, !quarantined, mode);
    assert.strictEqual(runner.availability().operational, false, 'GPU probe cannot enable missing registry stage');
    if (mode === 'probe') assert.strictEqual(runner.availability().gpu_webgl, 'validated');
    if (quarantined) {
      assert.strictEqual(runner.availability().quarantined, true);
      assert.strictEqual((await runner.probeGpu()).termination_confirmed, false);
    }
    if (mode === 'cli-unconfirmed') assert.ok(operations.some(args => args[1] === 'rm'), 'Container removal still runs after an unconfirmed CLI exit');
    if (mode === 'blocked-output') assert.strictEqual(output.destroyed, true, 'Abort the blocked private artifact writer');
    const refused = await runner.runStream(payload, {}, Readable.from(['zip']), output);
    assert.strictEqual(refused.code, 'remotion_registry_installation_unavailable');
    output.destroy();
  }
  console.log('Remotion payload, hardware-only GPU, sandbox lifecycle, cleanup quarantine and registry fail-closed tests passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

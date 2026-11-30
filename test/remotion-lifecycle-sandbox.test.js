'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Readable, Writable } = require('node:stream');
const { createRemotionLifecycleSandbox, validateLifecycleSettings } = require('../src/remotion-lifecycle-sandbox');
const { CONTRACT, MAX_WIRE, invocation } = require('../sandbox/remotion-lifecycle/lifecycle.cjs');

const image = 'sha256:' + 'a'.repeat(64);
const settings = { contract: CONTRACT, input_sha256: 'b'.repeat(64), input_size_bytes: 32 };
const sink = () => new Writable({ write(chunk, encoding, next) { next(); } });

function fakeDocker(mode, operations, started) {
  let create, attach, present = false;
  return (executable, cli, options) => {
    const args = cli.slice(2), command = args[1];
    operations.push(command);
    assert.deepEqual(Object.keys(options.env).sort(), process.platform === 'win32'
      ? ['DOCKER_CONFIG', 'HOME', 'PATH', 'SystemRoot'] : ['DOCKER_CONFIG', 'HOME', 'PATH']);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdin.resume();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    function finish(data = '', code = 0, signal) {
      child.stdout.end(data);
      child.emit('close', code, signal);
    }
    child.kill = () => { operations.push('kill'); if (mode !== 'unconfirmed') finish('', null, 'SIGKILL'); };
    setImmediate(() => {
      if (command === 'create') {
        create = args;
        present = true;
        for (const option of ['--gpus', '--volume', '--mount', '--privileged', '--pid', '--device']) assert.ok(!args.includes(option));
        finish('a'.repeat(64));
      } else if (command === 'inspect' && !args.includes('--format')) {
        const environment = create.flatMap((arg, index) => arg === '--env' ? [create[index + 1]] : []);
        if (mode === 'env') environment.push('HTTPS_PROXY=https://fixture.invalid');
        finish(JSON.stringify([{
          Image: image, Path: '/usr/bin/python3', Args: ['/opt/relay/lifecycle/bootstrap.py'],
          Config: { Env: environment, User: '10001:10001', OpenStdin: true, Tty: false },
          HostConfig: { Runtime: 'runc', NetworkMode: 'none', PidMode: mode === 'pid' ? 'container:shared' : '',
            IpcMode: 'private', UTSMode: '', CgroupnsMode: 'private', Init: false,
            ReadonlyRootfs: true, Privileged: false, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges=true'],
            Memory: 4294967296, MemorySwap: 4294967296, PidsLimit: 128, NanoCpus: 2e9,
            Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=3g,mode=1777' }, LogConfig: { Type: 'none' } },
          Mounts: mode === 'mount' ? [{}] : [], NetworkSettings: { Networks: { none: {} } },
        }]));
      } else if (command === 'start') {
        attach = finish;
        started();
        if (['cancel', 'timeout', 'unconfirmed'].includes(mode)) return;
        const write = () => finish(Buffer.alloc(64), 0);
        if (child.stdin.readableEnded) write();
        else child.stdin.on('end', write);
      } else if (command === 'inspect') {
        finish(JSON.stringify({ Running: false, Status: 'exited', ExitCode: 0, OOMKilled: mode === 'oom' }));
      } else if (command === 'rm') {
        present = mode === 'cleanup';
        if (['cancel', 'timeout'].includes(mode)) attach('', 137);
        finish();
      } else if (command === 'ls') {
        finish(present ? 'a'.repeat(64) : '');
      }
    });
    return child;
  };
}

(async () => {
  assert.equal(validateLifecycleSettings({ ...settings, input_size_bytes: MAX_WIRE }).input_size_bytes, MAX_WIRE);
  assert.equal(validateLifecycleSettings({ ...settings, input_size_bytes: MAX_WIRE + 1 }), null);
  assert.equal(validateLifecycleSettings({ ...settings, input_sha256: [settings.input_sha256] }), null);
  assert.equal(validateLifecycleSettings({ ...settings, input_sha256: settings.input_sha256 + '\n' }), null);
  assert.deepEqual(invocation(settings).args.slice(0, 4), ['rebuild', '--offline', '--ignore-scripts=false', '--dangerously-allow-all-scripts']);
  const disabled = createRemotionLifecycleSandbox();
  assert.equal((await disabled.runStream(settings, {}, Readable.from(['unused']))).code, 'remotion_lifecycle_acceptance_required');
  assert.equal((await disabled.runDevelopmentStream(settings, {}, Readable.from(['unused']), sink())).code, 'remotion_lifecycle_configuration_required');
  for (const mode of ['success', 'oom', 'pid', 'env', 'mount', 'cancel', 'timeout', 'cleanup', 'unconfirmed']) {
    const operations = [];
    let signalStarted;
    const started = new Promise(resolve => { signalStarted = resolve; });
    const worker = createRemotionLifecycleSandbox({ developmentEnabled: true, dockerExecutable: process.execPath, imageId: image,
      timeoutMs: 100, stopGraceMs: 20, spawn: fakeDocker(mode, operations, signalStarted) });
    const signal = new AbortController();
    const input = ['cancel', 'timeout', 'unconfirmed'].includes(mode) ? new PassThrough() : Readable.from([Buffer.alloc(32)]);
    const running = worker.runDevelopmentStream(settings, { signal: signal.signal }, input, sink());
    if (mode === 'cancel') { await started; signal.abort(); }
    const result = await running;
    assert.equal(result.success, mode === 'success', mode);
    assert.equal(result.termination_confirmed, !['cleanup', 'unconfirmed'].includes(mode), mode);
    assert.equal(worker.availability().quarantined, !result.termination_confirmed, mode);
    assert.equal(worker.availability().occupied, false, mode);
    assert.equal(worker.availability().operational, false, mode);
    assert.equal(operations.includes('start'), !['pid', 'env', 'mount'].includes(mode), mode);
    assert.ok(operations.indexOf('ls') > operations.indexOf('rm'), mode);
    if (mode === 'cancel') assert.equal(result.code, 'remotion_cancelled');
    if (mode === 'timeout') assert.equal(result.code, 'remotion_lifecycle_timeout');
    if (mode === 'unconfirmed') assert.ok(operations.indexOf('kill') > operations.indexOf('ls'));
  }
  console.log('Remotion lifecycle configuration, deadline, cancellation, and teardown tests passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

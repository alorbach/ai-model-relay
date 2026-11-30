'use strict';
const assert = require('assert');
const { EventEmitter } = require('events');
const { PassThrough, Readable, Writable } = require('stream');
const { createRegistryInstallerSandbox } = require('../src/remotion-registry-sandbox');
const IMAGE = 'sha256:' + 'a'.repeat(64);
const PATH = '/example/-/example-1.0.0.tgz';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function docker(mode, operations) {
  const containers = new Map(), networks = new Set(), volumes = new Set(), attached = new Map();
  return (executable, arguments_, settings) => {
    assert.strictEqual(settings.shell, false);
    assert.strictEqual(settings.env.HTTPS_PROXY, undefined);
    assert.strictEqual(settings.env.DOCKER_HOST, undefined);
    const args = arguments_.slice(2);
    operations.push(args);
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdin.resume();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => {
      operations.push(['cli', 'kill', args[0], args[1], args.at(-1)]);
      child.stdin.destroy(); child.stdout.destroy();
      if (mode !== 'cli-unconfirmed') setImmediate(() => child.emit('close', -1));
    };
    const finish = (text = '', code = 0) => { child.stdout.end(text); child.emit('close', code); };
    const arg = key => args[args.indexOf(key) + 1];
    setImmediate(() => {
      if (args[0] === 'volume') {
        if (args[1] === 'create') { volumes.add(args.at(-1)); return finish(args.at(-1)); }
        if (args[1] === 'rm') { if (mode !== 'cleanup-fail') volumes.delete(args.at(-1)); return finish(args.at(-1)); }
        if (args[1] === 'ls') return finish([...volumes].join('\n'));
      }
      if (args[0] === 'network') {
        if (args[1] === 'create') {
          if (mode === 'late-create') { setTimeout(() => networks.add(args.at(-1)), 500); return; }
          networks.add(args.at(-1)); return finish('b'.repeat(64));
        }
        if (args[1] === 'connect') { containers.get(args.at(-1)).networks.push(args[2]); return finish(); }
        if (args[1] === 'inspect') return finish(JSON.stringify([{ Name: args.at(-1), Internal: args.at(-1).endsWith('-private'), EnableIPv6: false, Driver: 'bridge', Containers: {} }]));
        if (args[1] === 'rm') { networks.delete(args.at(-1)); return finish(args.at(-1)); }
        if (args[1] === 'ls') return finish([...networks].join('\n'));
      }
      if (args[1] === 'create') {
        for (const value of ['--read-only', '--cap-drop', 'ALL', '--memory-swap', '--tmpfs', '--sysctl']) assert.ok(args.includes(value));
        for (const value of ['--volume', '--privileged', '--publish', 'host', '/var/run/docker.sock']) assert.ok(!args.includes(value));
        if (args.includes('--mount')) assert.match(arg('--mount'), /^type=volume,source=relay-registry-[a-f0-9-]+-channel,target=\/relay-channel(?:,readonly)?$/);
        assert.strictEqual(arg('--user'), '10001:10001');
        assert.strictEqual(arg('--pull'), 'never');
        assert.ok(args.includes('net.ipv4.ip_forward=0'));
        const name = arg('--name');
        containers.set(name, { networks: [arg('--network')], args });
        return finish('a'.repeat(64), mode === 'create-fail' ? 1 : 0);
      }
      if (args[1] === 'inspect') {
        if (args.includes('--format')) return finish(JSON.stringify({ Running: false, Status: 'exited', ExitCode: 0, OOMKilled: mode === 'oom' }));
        const container = containers.get(args.at(-1));
        const sysctls = {};
        for (let index = 0; index < container.args.length; index++) {
          if (container.args[index] === '--sysctl') {
            const [key, value] = container.args[index + 1].split('=');
            sysctls[key] = value;
          }
        }
        const mounted = container.args.includes('--mount') ? container.args[container.args.indexOf('--mount') + 1] : '';
        return finish(JSON.stringify([{ Image: IMAGE, Config: { User: '10001:10001' },
          HostConfig: { ReadonlyRootfs: true, Privileged: false, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges=true'],
            Runtime: 'runc',
            NetworkMode: container.networks[0], Sysctls: sysctls, Dns: ['127.0.0.1'], Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=2g,mode=1777' },
            Memory: mode === 'inspect-fail' ? 0 : 2147483648, MemorySwap: 2147483648, PidsLimit: 128, NanoCpus: 2000000000, LogConfig: { Type: 'none' } },
          Mounts: mounted ? [{ Type: 'volume', Name: /source=([^,]+)/.exec(mounted)[1], Destination: '/relay-channel', RW: !mounted.endsWith(',readonly') }] : [], NetworkSettings: { Networks: Object.fromEntries(container.networks.map(name => [name, {}])) } }]));
      }
      if (args[1] === 'start') {
        attached.set(args.at(-1), child);
        if (args.at(-1).endsWith('-gateway')) {
          const onReady = () => {
            if (mode === 'gateway-fail') return finish('', 1);
            child.stdout.write('{"ready":true}\n');
            if (mode === 'signalled-start') setTimeout(() => { child.stdout.end(); child.emit('close', null, 'SIGKILL'); }, 1);
          };
          if (child.stdin.readableEnded) onReady(); else child.stdin.once('end', onReady);
          return;
        }
        if (['timeout', 'cancel', 'cli-unconfirmed'].includes(mode)) return;
        const onInstall = () => {
          if (mode === 'slow-close-stalled-output') return child.stdout.end(Buffer.alloc(256, 1));
          finish(Buffer.alloc(256, 1));
        };
        if (child.stdin.readableEnded) onInstall(); else child.stdin.once('end', onInstall);
        return;
      }
      if (args[1] === 'rm') {
        if (mode !== 'cleanup-fail') containers.delete(args.at(-1));
        const running = attached.get(args.at(-1));
        if (running && mode !== 'cli-unconfirmed') {
          if (mode === 'slow-close-stalled-output' && args.at(-1).endsWith('-installer')) setTimeout(() => { running.stdout.end(); running.emit('close', 137); }, 25);
          else { running.stdout.end(); running.emit('close', 137); }
        }
        return setTimeout(() => finish(args.at(-1)), 5);
      }
      if (args[1] === 'ls') return finish([...containers.keys()].join('\n'));
      assert.fail('Unexpected operation ' + args.join(' '));
    });
    return child;
  };
}

(async () => {
  for (const mode of ['success', 'success-iterable', 'create-fail', 'late-create', 'inspect-fail', 'gateway-fail', 'oom', 'timeout', 'cancel', 'cleanup-fail', 'cli-unconfirmed', 'signalled-start', 'blocked-output', 'slow-close-stalled-output']) {
    const operations = [], controller = new AbortController();
    const lane = createRegistryInstallerSandbox({ developmentEnabled: true, dockerExecutable: process.execPath,
      installerImageId: IMAGE, gatewayImageId: IMAGE, spawn: docker(mode, operations), timeoutMs: 150, stopGraceMs: 20 });
    const output = ['blocked-output', 'slow-close-stalled-output'].includes(mode) ? new Writable({ write(chunk, encoding, callback) {} }) : new PassThrough();
    if (mode === 'slow-close-stalled-output') output.destroy = function() { return this; }; // Caller deliberately refuses both write and destroy completion.
    output.resume?.();
    const input = mode === 'success-iterable' ? (async function* () { yield Buffer.from('zip'); })() : Readable.from(['zip']);
    const promise = lane.runDevelopmentInstallation({ paths: [PATH] }, { signal: controller.signal }, input, output);
    assert.strictEqual((await lane.runDevelopmentInstallation({ paths: [] }, {}, Readable.from(['zip']), new PassThrough())).code, 'remotion_busy');
    if (mode === 'cancel') {
      while (!operations.some(args => args[1] === 'start' && args.at(-1).endsWith('-installer'))) await wait(1);
      controller.abort();
    }
    let watchdog;
    const result = await Promise.race([promise, new Promise((resolve, reject) => { watchdog = setTimeout(() => reject(new Error('Hung ' + mode)), 1500); })]).finally(() => clearTimeout(watchdog));
    assert.strictEqual(result.success, ['success', 'success-iterable'].includes(mode), mode);
    assert.strictEqual(result.termination_confirmed, !['cleanup-fail', 'cli-unconfirmed', 'signalled-start', 'blocked-output', 'slow-close-stalled-output', 'late-create'].includes(mode), mode);
    assert.strictEqual(lane.availability().operational, false);
    assert.strictEqual(lane.availability().occupied, false);
    assert.strictEqual(operations.filter(args => args[1] === 'rm').length, 4, mode);
    if (['success', 'timeout', 'cancel'].includes(mode)) assert.strictEqual(operations.some(args => args[0] === 'cli' && args[1] === 'kill'), false, 'Daemon removal must precede normal attach close, including cancellation');
    if (mode === 'cli-unconfirmed') assert.ok(operations.some(args => args[0] === 'cli' && args[1] === 'kill'), 'Missing attach close requires bounded fail-closed fallback');
    if (mode === 'late-create') {
      assert.strictEqual(lane.availability().quarantined, true, 'CLI close and empty inventory cannot exclude a late daemon mutation');
      const attempted = operations.length;
      assert.strictEqual((await lane.runDevelopmentInstallation({ paths: [PATH] }, {}, Readable.from(['zip']), new PassThrough())).termination_confirmed, false);
      assert.strictEqual(operations.length, attempted);
    }
    if (mode === 'success') {
      const installer = operations.find(args => args[1] === 'create' && args.includes('RELAY_REGISTRY_EXPORT=1'));
      assert.strictEqual(installer[installer.indexOf('--dns') + 1], '127.0.0.1');
      assert.strictEqual(result.size_bytes, 256);
    }
    output.destroy();
  }
  const operations = [];
  const lane = createRegistryInstallerSandbox({ developmentEnabled: true, dockerExecutable: process.execPath,
    installerImageId: IMAGE, gatewayImageId: IMAGE, spawn: docker('success', operations) });
  for (const paths of [['/../../x'], [PATH, PATH], ['https://evil.test/x'], undefined]) {
    const result = await lane.runDevelopmentInstallation({ paths }, {}, Readable.from(['zip']), new PassThrough());
    assert.strictEqual(result.success, false);
  }
  assert.strictEqual(operations.length, 0);
  for (const mode of ['success', 'cleanup-fail', 'timeout', 'blocked-output', 'inspect-fail']) {
    const operations = [];
    const lane = createRegistryInstallerSandbox({ developmentEnabled: true, transport: 'unix', dockerExecutable: process.execPath,
      installerImageId: IMAGE, gatewayImageId: IMAGE, spawn: docker(mode, operations), timeoutMs: 150, stopGraceMs: 20 });
    const output = mode === 'blocked-output' ? new Writable({ write(chunk, encoding, callback) {} }) : new PassThrough();
    output.resume?.();
    const result = await lane.runDevelopmentInstallation({ paths: [PATH], sourceLockSha256: 'f'.repeat(64) }, {}, Readable.from(['zip']), output);
    assert.strictEqual(result.success, mode === 'success', mode);
    assert.strictEqual(result.termination_confirmed, !['cleanup-fail', 'blocked-output'].includes(mode), mode);
    assert.strictEqual(operations.some(args => args[0] === 'network'), false, 'Socket transport creates no shared network');
    const installArgs = operations.find(args => args[1] === 'create' && args.includes('RELAY_REGISTRY_EXPORT=1'));
    assert.strictEqual(installArgs[installArgs.indexOf('--network') + 1], 'none');
    assert.ok(installArgs.includes('RELAY_REGISTRY_SOURCE_LOCK_SHA256=' + 'f'.repeat(64)));
    assert.strictEqual(operations.filter(args => args[1] === 'rm').length, 3);
    assert.strictEqual(lane.availability().operational, false);
    output.destroy();
  }
  console.log('Experimental registry Docker topology, bounded transport, failures, cancellation and cleanup tests passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

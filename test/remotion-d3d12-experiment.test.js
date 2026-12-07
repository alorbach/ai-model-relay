'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createHash } = require('node:crypto');
const vm = require('node:vm');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { containerArgs, inspectBoundary, pinnedSource, pinnedDetailSource, maintenanceSnapshot, safeDockerMounts, relaySnapshotScript,
  runExperiment, runQueuedD3D12Probe, DRIVER_IMAGE, MESA25_DRIVER_IMAGE } = require('../src/remotion-d3d12-experiment');
const { createStartupRemotionProbe } = require('../src/operator-gpu-coordinator');
const { JobManager } = require('../src/job-manager');
const { createServer } = require('../src/server');
const { runBounded, cleanupNamed } = require('../src/remotion-d3d12-runtime');
const { acquireMaintenanceLock } = require('../src/remotion-d3d12-lock');
const { accepted, probeMesaEgl, probeEglDependencyChecks, probeEglWithDetails, verifyBrowser, verifyPixels, IMAGE, DRIVER_PINS } = require('../sandbox/remotion-d3d12/probe.cjs');
const { FIXED_PROGRAMS } = require('../sandbox/remotion-d3d12/egl-diagnostic-primitives.cjs');
const { projectD3D12RendererCheck, operatorRemotionProbeMode } = require('../src/remotion-probe-config');

test('surfaceless variant is explicit and alters only the GPU worker environment', async () => {
  assert.equal(operatorRemotionProbeMode('d3d12-surfaceless'), 'd3d12-surfaceless');
  assert.equal(operatorRemotionProbeMode('d3d12'), 'd3d12');
  const normal = containerArgs('test', 'probe()', true);
  const variant = containerArgs('test', 'probe()', true, false, IMAGE, { mesaSurfaceless: true });
  const insertion = variant.indexOf('LIBGL_ALWAYS_SOFTWARE=1');
  assert.ok(insertion > 0);
  assert.equal(variant[insertion - 1], '--env');
  variant.splice(insertion - 1, 2);
  assert.deepEqual(variant, normal);
  assert.ok(!containerArgs('test', 'probe()', false, false, IMAGE, { mesaSurfaceless: true }).includes('LIBGL_ALWAYS_SOFTWARE=1'));
  await assert.rejects(runExperiment('--hardware', { mesaSurfaceless: true }), { code: 'ERR_ASSERTION' });
});

test('hardware acceptance requires NVIDIA D3D12 in both WebGL contexts and browser CDP', () => {
  const hardware = 'ANGLE (Microsoft Corporation, D3D12 (NVIDIA GeForce RTX 3060), OpenGL 4.5)';
  const probe = { webgl: hardware, webgl2: hardware, cdp: hardware, features: { webgl: 'enabled', webgl2: 'enabled' },
    pixel: [255, 0, 0, 255], flags: ['--use-gl=angle', '--use-angle=gl-egl', '--ozone-platform=headless', '--disable-software-rasterizer'] };
  assert.equal(accepted(probe), true);
  for (const field of ['webgl', 'webgl2', 'cdp']) {
    for (const name of [null, '', 'ANGLE (Mesa llvmpipe)', 'ANGLE (Google SwiftShader)', 'ANGLE (D3D12 (Microsoft Basic Render Driver))',
      'ANGLE (D3D12 (AMD Radeon))', 'ANGLE (NVIDIA GeForce RTX 3060)', `${hardware} Software`]) {
      assert.equal(accepted({ ...probe, [field]: name }), false);
    }
  }
  assert.equal(accepted({ ...probe, pixel: null }), false);
  assert.equal(accepted({ ...probe, features: { ...probe.features, webgl2: 'disabled_software' } }), false);
  assert.equal(accepted({ ...probe, flags: [...probe.flags, '--enable-unsafe-swiftshader'] }), false);
  assert.equal(accepted({ ...probe, flags: [...probe.flags, '--use-angle=swiftshader'] }), false);
});

test('browser diagnostics capture CDP before WebGL and identify an interrupted observation stage', async () => {
  const events = [];
  const flags = ['--use-gl=angle', '--use-angle=gl-egl', '--ozone-platform=headless', '--disable-software-rasterizer',
    '--user-data-dir=/private/file'];
  const browser = {
    connection: {
      async send(method) {
        events.push(method);
        if (method === 'SystemInfo.getInfo') {
          return { value: { gpu: { auxAttributes: { glRenderer: 'ANGLE (Mesa llvmpipe, /private/file)' },
            featureStatus: { webgl: 'enabled', webgl2: 'disabled_software' } } } };
        }
        return { value: { arguments: flags } };
      },
    },
    async newPage() {
      events.push('open');
      return {
        async evaluate() {
          events.push('webgl');
          return { webgl: 'unidentified /private/file', webgl2: null, gl1: true, gl2: false, pixel: null };
        },
        async close() { events.push('close'); },
      };
    },
  };
  const diagnostics = {};
  const browserEvidence = await verifyBrowser(browser, diagnostics);
  assert.equal(accepted(browserEvidence), false);
  assert.deepEqual(events, ['SystemInfo.getInfo', 'Browser.getBrowserCommandLine', 'open', 'webgl', 'close']);
  assert.deepEqual(diagnostics, { step: 'complete', cdp: 'llvmpipe', webgl_feature: 'enabled', webgl2_feature: 'software',
    flags: 'expected', webgl: 'other', webgl2: 'context_unavailable', readback: 'unavailable' });

  const interrupted = {};
  const before = browser.connection.send;
  browser.connection.send = method => {
    if (method === 'Browser.getBrowserCommandLine') throw new Error('test-only private details');
    return before(method);
  };
  browser.newPage = () => assert.fail('WebGL must not be reported when its prerequisite failed');
  await assert.rejects(verifyBrowser(browser, interrupted), /test-only/);
  assert.deepEqual(interrupted, { step: 'cdp_command_line', cdp: 'llvmpipe', webgl_feature: 'enabled', webgl2_feature: 'software' });
});

test('Mesa EGL helper is fixed, bounded and returns only categorized observations', () => {
  const expected = { stage: 'complete', outcome: 'passed', renderer: 'nvidia_d3d12', readback: 'passed' };
  const result = probeMesaEgl((executable, args, options) => {
    assert.equal(executable, '/usr/bin/python3');
    assert.deepEqual(args.slice(0, 2), ['-I', '-c']);
    assert.match(args[2], /eglGetPlatformDisplay/);
    assert.match(args[2], /EGL_PLATFORM_SURFACELESS_MESA/);
    assert.match(args[2], /eglGetProcAddress/);
    assert.equal(options.timeout, 5000);
    assert.equal(options.killSignal, 'SIGKILL');
    assert.equal(options.maxBuffer, 16 * 1024);
    return { status: 0, stdout: JSON.stringify({ ...expected, raw: 'private URL and renderer name' }), stderr: 'private log' };
  });
  assert.deepEqual(result, expected);
  assert.deepEqual(probeMesaEgl(() => ({ status: 0, stdout: JSON.stringify({
    stage: 'renderer', outcome: 'rejected', renderer: 'unexpected path', readback: 'private value',
  }) })), { stage: 'renderer', outcome: 'rejected' });
  assert.deepEqual(probeMesaEgl(() => ({ error: { code: 'ETIMEDOUT' } })), { stage: 'process', outcome: 'timeout' });
  assert.deepEqual(probeMesaEgl(() => ({ status: 1, stdout: JSON.stringify(expected) })), { stage: 'process', outcome: 'error' });
  assert.deepEqual(probeMesaEgl(() => ({ status: 0, stdout: JSON.stringify({ stage: 'initialize', outcome: 'error',
    initialize: { result: 'egl_false', egl_error: 'not_initialized' } }) })),
  { stage: 'initialize', outcome: 'error', initialize: { result: 'egl_false', egl_error: 'not_initialized' } });
});

test('EGL initialize failure runs only the fixed bounded dependency checks inside the existing worker', () => {
  const calls = [];
  const checks = probeEglDependencyChecks((executable, args, options) => {
    const expected = FIXED_PROGRAMS[calls.length];
    calls.push(expected.id);
    assert.equal(executable, '/usr/bin/python3');
    assert.deepEqual(args, ['-I', '-c', expected.program]);
    assert.deepEqual({ timeout: options.timeout, killSignal: options.killSignal, maxBuffer: options.maxBuffer, stdio: options.stdio },
      { timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    if (expected.id === 'egl_mesa') return { error: { code: 'ETIMEDOUT' }, stderr: 'secret path' };
    if (expected.id === 'gallium_d3d12') return { status: 0, stdout: '{"outcome":"loaded","raw":"secret"}' };
    if (expected.id === 'nvidia_umd') return { status: 1, stderr: 'secret' };
    return { status: 0, stdout: JSON.stringify({ outcome: expected.id === 'dxg' ? 'opened' : 'loaded' }) };
  });
  assert.deepEqual(calls, FIXED_PROGRAMS.map(item => item.id));
  assert.equal(checks.dxg, 'opened');
  assert.equal(checks.egl_mesa, 'timeout');
  assert.equal(checks.gallium_d3d12, 'invalid');
  assert.equal(checks.nvidia_umd, 'process_error');
  assert.ok(!JSON.stringify(checks).includes('secret'));
  const failure = { stage: 'initialize', outcome: 'error', initialize: { result: 'egl_false', egl_error: 'not_initialized' } };
  let count = 0;
  const value = probeEglWithDetails(() => failure, () => { count++; return checks; });
  assert.equal(count, 1);
  assert.deepEqual(value.checks, checks);
  assert.equal(failure.checks, undefined);
  for (const other of [{ stage: 'complete', outcome: 'passed' }, { stage: 'process', outcome: 'timeout' },
    { stage: 'initialize', outcome: 'error' }, { stage: 'initialize', outcome: 'error', initialize: { result: 'ok' } }]) {
    assert.deepEqual(probeEglWithDetails(() => other, () => assert.fail('unexpected extra checks')), other);
  }
});

test('queued EGL evidence preserves allowlisted detail and refuses unrelated or malformed diagnostics', () => {
  const checks = Object.fromEntries(FIXED_PROGRAMS.map(({ id }) => [id, id === 'dxg' ? 'opened' : 'loaded']));
  const source = { stage: 'pre_render', outcome: 'rejected', egl: { stage: 'initialize', outcome: 'error',
    initialize: { result: 'egl_false', egl_error: 'not_initialized' }, checks },
  before: { step: 'complete', cdp: 'unavailable', webgl: 'context_unavailable' } };
  const projected = projectD3D12RendererCheck(source);
  assert.deepEqual(projected.egl.initialize, source.egl.initialize);
  assert.deepEqual(projected.egl.checks, checks);
  const malformed = structuredClone(source);
  malformed.egl.checks.dxcore = '/private/path';
  assert.equal(projectD3D12RendererCheck(malformed).egl.checks, undefined);
  const unrelated = structuredClone(source);
  unrelated.egl.stage = 'complete'; unrelated.egl.outcome = 'passed';
  assert.equal(projectD3D12RendererCheck(unrelated).egl.checks, undefined);
  assert.equal(projectD3D12RendererCheck(unrelated).egl.initialize, undefined);
});

test('GPU command adds only the fixed read-write device and no host mounts', () => {
  for (const gpu of [false, true]) {
    const args = containerArgs('test', 'probe()', gpu);
    const options = key => args.flatMap((arg, index) => arg === key ? [args[index + 1]] : []);
    assert.deepEqual(options('--network'), ['none']);
    assert.ok(args.includes('--read-only') && args.includes(IMAGE));
    assert.ok(!args.includes('--privileged') && !args.includes('--gpus') && !args.includes('--cap-add'));
    assert.deepEqual(options('--device'), gpu ? ['/dev/dxg:/dev/dxg:rw'] : []);
    assert.deepEqual(options('--mount'), []);
  }
});

test('copy-only staging evidence requires a writable, never-started container without devices or mounts', () => {
  const inspection = {
    Name: '/staging', Image: IMAGE, State: { Status: 'created', StartedAt: '0001-01-01T00:00:00Z' }, Mounts: [],
    NetworkSettings: { Networks: { none: {} } },
    HostConfig: { Runtime: 'runc', NetworkMode: 'none', IpcMode: 'private', CgroupnsMode: 'private', PidMode: '',
      ReadonlyRootfs: false, Privileged: false, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges=true'], PublishAllPorts: false,
      NanoCpus: 2e9, Memory: 5 * 1024 ** 3, MemorySwap: 5 * 1024 ** 3, PidsLimit: 256, ShmSize: 128 * 1024 ** 2,
      LogConfig: { Type: 'none' }, Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=2g,mode=1777' },
      Ulimits: [{ Name: 'core', Hard: 0, Soft: 0 }, { Name: 'fsize', Hard: 536870912, Soft: 536870912 }] },
    Config: { User: '10001:10001', Entrypoint: ['/usr/local/bin/node'], Cmd: ['-e', ''], OpenStdin: false,
      Env: ['NVIDIA_VISIBLE_DEVICES=void'] },
  };
  const verify = value => inspectBoundary(value, 'staging', '', false, false, IMAGE, { staging: true });
  const { state, started_at, read_only, network, mounts, devices } = verify(inspection);
  assert.deepEqual({ state, started_at, read_only, network, mounts, devices },
    { state: 'created', started_at: '0001-01-01T00:00:00Z', read_only: false, network: 'none', mounts: [], devices: [] });
  assert.throws(() => verify({ ...inspection, State: { ...inspection.State, StartedAt: '2026-11-30T00:00:00Z' } }));
  assert.throws(() => verify({ ...inspection, Mounts: [{ Type: 'bind' }] }));
  assert.throws(() => verify({ ...inspection, HostConfig: { ...inspection.HostConfig, Devices: [{ PathOnHost: '/dev/dxg' }] } }));
  assert.throws(() => verify({ ...inspection, HostConfig: { ...inspection.HostConfig, NetworkMode: 'bridge' } }));
});

test('a changed worker fails its SHA pin', () => {
  const source = fs.readFileSync(path.join(__dirname, '../sandbox/remotion-d3d12/probe.cjs'), 'utf8');
  assert.ok(pinnedSource(source).includes('async function probe()'));
  assert.throws(() => pinnedSource(source + '\nprocess.exit(0)'), /does not match reviewed digest/);
  const details = fs.readFileSync(path.join(__dirname, '../sandbox/remotion-d3d12/egl-diagnostic-primitives.cjs'), 'utf8');
  assert.ok(pinnedDetailSource(details).includes('initialize_with_diagnostic'));
  assert.throws(() => pinnedDetailSource(details + '\nprocess.exit(0)'), /does not match reviewed digest/);
});

test('decoded pixels must match multiple fixture frames', () => {
  const frameBytes = 128 * 128 * 3;
  const rgb = Buffer.alloc(30 * frameBytes);
  const samples = [0, 7, 14, 22, 29];
  for (const frame of samples) {
    const pos = frame * frameBytes + (64 * 128 + 64) * 3;
    rgb.set([Math.round(frame / 29 * 255), 64, 191], pos);
  }
  assert.deepEqual(verifyPixels(rgb).map(sample => sample.frame), samples);
  assert.throws(() => verifyPixels(Buffer.alloc(rgb.length)), /decoded fixture pixel mismatch/);
  assert.throws(() => verifyPixels(rgb.subarray(0, rgb.length - 1)));
});

test('interruption kills the CLI and refuses to claim closure if close is never observed', async () => {
  const controller = new AbortController();
  let killed = false;
  let unref = false;
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: () => { killed = true; }, unref: () => { unref = true; } });
  const done = runBounded('unused', [], { start: () => child, signal: controller.signal, closeGrace: 10 });
  controller.abort();
  const result = await done;
  assert.ok(killed && unref);
  assert.deepEqual([result.ok, result.closed, result.reason], [false, false, 'interrupted']);
});

test('timeout records an observed CLI close and cleanup fails closed when daemon state is unknown', async () => {
  const result = await runBounded(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { timeout: 30 });
  assert.deepEqual([result.ok, result.closed, result.reason], [false, true, 'timeout']);
  const attempts = [];
  const pending = await cleanupNamed(['confirmed', 'unknown'], async name => {
    attempts.push(`list-${name}`);
    return name === 'unknown' ? { ok: false } : { ok: true, stdout: '' };
  }, async name => { attempts.push(`remove-${name}`); return { ok: false }; });
  assert.deepEqual(pending, ['unknown']);
  assert.deepEqual(attempts, ['list-confirmed', 'list-confirmed', 'list-unknown', 'remove-unknown', 'list-unknown']);
});

test('maintenance checks reject active Relay, foreign containers and reported NVIDIA work', async () => {
  const idle = { relay: 0, listener: 0, wsl: 'docker-desktop', docker: '', compute: '', utilization: 0 };
  async function check(overrides) {
    const state = { ...idle, ...overrides };
    const text = (value, encoding = 'utf8') => ({ ok: true, stdout: Buffer.from(value, encoding) });
    return maintenanceSnapshot(async args => ({ stdout: args[1] === 'ls' ? state.docker : '[{}]\tnull\tnull\t"runc"\tfalse\tnull\tnull\t[]' }), async (executable, args) => {
      if (executable.endsWith('powershell.exe')) return text(JSON.stringify({ relay_candidates: state.relay, default_port_listeners: state.listener }));
      if (executable.endsWith('wsl.exe')) return text(state.wsl, 'utf16le');
      if (args[0].startsWith('--query-compute')) return text(state.compute);
      return text(`NVIDIA GeForce RTX 3060, ${state.utilization}`);
    });
  }
  assert.equal((await check({})).nvidia.compute_processes, 0);
  await assert.rejects(check({ relay: 1 }), /stop Relay gracefully/);
  await assert.rejects(check({ listener: 1 }), /stop Relay gracefully/);
  await assert.rejects(check({ wsl: 'docker-desktop\r\nUbuntu' }), /another WSL distribution/);
  await assert.rejects(check({ docker: '1'.repeat(64) }), /another running Docker workload/);
  await assert.rejects(check({ compute: '1234' }), /NVIDIA compute activity/);
  await assert.rejects(check({ utilization: 1 }), /NVIDIA utilization/);
});

test('maintenance mount inspection rejects explicit and indirect GPU path exposure', () => {
  assert.equal(safeDockerMounts(['/opt/data:/data:ro'], null, [{ Type: 'bind', Source: '/opt/data', Destination: '/data' }]), false);
  assert.equal(safeDockerMounts(null, [{ Type: 'volume', Source: 'ordinary-volume', Target: '/data' }], []), false);
  assert.equal(safeDockerMounts([], null, [{ Type: 'volume', Source: '/var/lib/docker/volumes/data/_data', Destination: '/data' }]), false);
  assert.equal(safeDockerMounts(null, [{ Type: 'tmpfs', Target: '/cache' }], []), true);
  for (const source of ['/', '/dev', '/dev/dxg', '/usr/lib', '/usr/lib/wsl/drivers', '/var/run/docker.sock', '/foo/libwsl/lib']) {
    assert.equal(safeDockerMounts([`${source}:/mnt/device:ro`], null, []), false);
    assert.equal(safeDockerMounts(null, [{ Type: 'bind', Source: source, Target: '/tmp/device' }], []), false);
    assert.equal(safeDockerMounts(null, null, [{ Type: 'bind', Source: source, Destination: '/tmp/device' }]), false);
  }
  for (const value of ['unparsed', ['/x:non-absolute'], [[]], [{ Type: 'unknown' }]]) {
    assert.equal(safeDockerMounts(value, null, []), false);
  }
});

test('Windows PowerShell correctly identifies packaged and source Relay processes', { skip: process.platform !== 'win32' }, async () => {
  const fixtures = String.raw`
  function Get-CimInstance {
    [pscustomobject]@{Name='AI Model Relay.exe'; CommandLine='irrelevant'; ProcessId=11}
    [pscustomobject]@{Name='node.exe'; CommandLine='node C:\scratch\server.js'; ProcessId=12}
    [pscustomobject]@{Name='node.exe'; CommandLine='node C:\scratch\serverXjs'; ProcessId=13}
    [pscustomobject]@{Name='notepad.exe'; CommandLine='notepad'}
  }
  function Get-NetTCPConnection {
    [pscustomobject]@{LocalPort=8765; OwningProcess=12}
    [pscustomobject]@{LocalPort=9164; OwningProcess=11}
  }
  `;
  const command = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = await runBounded(command, ['-NoProfile', '-NonInteractive', '-Command', fixtures + relaySnapshotScript]);
  assert.ok(result.ok, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.toString('utf8')), { relay_candidates: 2, default_port_listeners: 1 });
});

function fakeEngine({ foreignMount = false, foreignCollision = false, unverifiedImage = false, interrupt, gpuStatus, gpuOutput,
  lateGpuSample = false, gpuChecks } = {}) {
  const containers = new Map(), started = [], released = [], events = [], capacityTimeouts = [];
  const outsideId = 'f'.repeat(64);
  const media = Buffer.alloc(40, 31);
  const reply = (value, { encoding = 'utf8', ...status } = {}) => ({ ok: true, closed: true, status: 0,
    stdout: Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), encoding), stderr: '', ...status });
  const ownerLabel = 'io.alorbach.relay.remotion-d3d12-owner';
  return {
    started, released, containers, events, capacityTimeouts,
    async takeLock(owner, file) {
      assert.match(owner, /^relay-remotion-d3d12-[0-9a-f-]{36}$/);
      assert.equal(file, undefined, 'The fixture must use the machine-wide lock path.');
      return { held: true, async finish(release) { released.push(release); return release; } };
    },
    async executeCommand(executable, args, options) {
      assert.equal(options.env.ProgramFiles, executable.endsWith('nvidia-smi.exe') ? 'C:\\Program Files' : undefined,
        'Only the NVIDIA-SMI child receives the fixed Windows Program Files path.');
      if (executable.endsWith('powershell.exe')) {
        events.push('windows-inventory');
        return reply({ relay_candidates: 0, default_port_listeners: 0 });
      }
      if (executable.endsWith('wsl.exe')) return reply('docker-desktop', { encoding: 'utf16le' });
      if (executable.endsWith('nvidia-smi.exe')) {
        if (args[0] === '--query-gpu=index,name,memory.total,memory.used,memory.free,utilization.gpu') {
          assert.equal(args[1], '--format=csv,noheader,nounits');
          assert.ok(options.timeout > 0 && options.timeout <= 3000);
          assert.equal(options.closeGrace, 1000);
          const sample = Array.isArray(gpuOutput) ? gpuOutput[Math.min(capacityTimeouts.length, gpuOutput.length - 1)] : gpuOutput;
          capacityTimeouts.push(options.timeout);
          events.push('gpu-capacity');
          if (lateGpuSample) await delay(options.timeout + 50);
          return reply(sample ?? '0, NVIDIA GeForce RTX 3060, 12288, 8000, 4096, 25', gpuStatus);
        }
        return reply(args[0].startsWith('--query-compute') ? '' : 'NVIDIA GeForce RTX 3060, 0');
      }
      assert.deepEqual(args.slice(2, 4), ['--host', 'npipe:////./pipe/dockerDesktopLinuxEngine']);
      const [scope, operation, ...params] = args.slice(4);
      if (scope === 'image' && operation === 'inspect') {
        return reply(unverifiedImage && params.at(-1) === DRIVER_IMAGE ? '' : params.at(-1));
      }
      if (scope === 'version') return reply('29.8.2');
      if (scope !== 'container') assert.fail(`unexpected Docker operation ${scope} ${operation}`);
      if (operation === 'ls') {
        const filter = params.find(value => value.startsWith('name='));
        if (!filter) {
          events.push('foreign-inventory');
          return reply(foreignMount ? outsideId : '');
        }
        return reply([...containers.values()].find(record => filter === `name=^${record.Name}$`)?.Id || '');
      }
      if (operation === 'inspect') {
        if (params.at(-1) === outsideId) {
          return reply('null\tnull\tnull\t"runc"\tfalse\t["/host:/data:ro"]\tnull\t[]');
        }
        const record = containers.get(params.at(-1)) || [...containers.values()].find(item => `/${params.at(-1)}` === item.Name);
        assert.ok(record);
        if (record.Name.endsWith('-gpu') && record.State.Status === 'created' && params[0] !== '--format') events.push('gpu-inspect');
        return reply(params[0] === '--format' ? `${record.Id} ${record.Config.Labels[ownerLabel]}` : [record]);
      }
      if (operation === 'create') {
        const name = params[params.indexOf('--name') + 1];
        const image = params.at(-3), worker = params.at(-1);
        assert.doesNotThrow(() => new vm.Script(worker));
        assert.match(worker, /const __relayEglDetails=/);
        // Node/libuv quote rules for a Windows CreateProcess command line.
        const quote = value => `"${String(value).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
        assert.ok([executable, ...args].map(quote).join(' ').length < 32767, 'Windows command line exceeds its system limit');
        if (name.endsWith('-gpu')) {
          const suffix = worker.lastIndexOf('\nPromise.resolve().then(() =>');
          assert.ok(suffix > 0);
          const context = { require, module: { exports: {} }, Buffer, process };
          vm.runInNewContext(worker.slice(0, suffix), context, { timeout: 1000 });
          assert.equal(typeof context.module.exports.probeEglDependencyChecks, 'function');
        }
        const gpu = params.includes('--device');
        const id = String(containers.size + 1).repeat(64);
        const collision = foreignCollision && gpu;
        const owner = collision ? 'foreign' : params[params.indexOf('--label') + 1].split('=')[1];
        const env = params.flatMap((value, index) => value === '--env' ? [params[index + 1]] : []);
        containers.set(id, {
          Id: id, Name: `/${name}`, Image: image, State: { Status: 'created' }, Mounts: [], NetworkSettings: { Networks: { none: {} } },
          HostConfig: { Runtime: 'runc', NetworkMode: 'none', IpcMode: 'private', CgroupnsMode: 'private', PidMode: '',
            ReadonlyRootfs: true, Privileged: false, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges=true'], PublishAllPorts: false,
            NanoCpus: 2e9, Memory: 5 * 1024 ** 3, MemorySwap: 5 * 1024 ** 3, PidsLimit: 256, ShmSize: 128 * 1024 ** 2,
            CpuShares: params.includes('--cpu-shares') ? Number(params[params.indexOf('--cpu-shares') + 1]) : 0,
            LogConfig: { Type: 'none' }, Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=2g,mode=1777' },
            Ulimits: [{ Name: 'core', Hard: 0, Soft: 0 }, { Name: 'fsize', Hard: 536870912, Soft: 536870912 }],
            Devices: gpu ? [{ PathOnHost: '/dev/dxg', PathInContainer: '/dev/dxg', CgroupPermissions: 'rw' }] : [] },
          Config: { User: '10001:10001', Entrypoint: ['/usr/local/bin/node'], Cmd: ['-e', worker], OpenStdin: params.includes('--interactive'),
            Env: env, Labels: { [ownerLabel]: owner } },
        });
        return collision ? reply('', { ok: false, status: 1 }) : reply(id);
      }
      if (operation === 'start') {
        const record = containers.get(params.at(-1));
        const role = record.Name.split('-').at(-1);
        if (role === 'gpu') events.push('gpu-start');
        started.push(record.Name.endsWith('-driver-cpu') ? 'driver-cpu' : role);
        if (role === 'gpu' && interrupt) {
          interrupt.abort();
          return reply('', { ok: false, reason: 'interrupted' });
        }
        record.State = { Status: 'exited', ExitCode: 0, Running: false, OOMKilled: false };
        if (record.Name.endsWith('-driver-cpu')) return reply(DRIVER_PINS);
        if (role === 'gpu') return reply(gpuChecks ?? { accepted: true, media: media.toString('base64') });
        if (role === 'verify') {
          assert.deepEqual(options.input, media);
          return reply({ sha256: createHash('sha256').update(media).digest('hex'), frames: 30 });
        }
        assert.equal(role, 'cpu');
        return reply({ mesa_d3d12_present: true, chromium: 'Chromium 156', verifier_executables: true });
      }
      if (operation === 'rm') {
        assert.equal(options.signal, undefined, 'Cleanup must complete after abort');
        const id = params.at(-1);
        assert.notEqual(id, outsideId);
        assert.equal(containers.get(id)?.Config.Labels[ownerLabel].startsWith('relay-remotion-d3d12-'), true);
        containers.delete(id);
        return reply(id);
      }
      assert.fail(`unexpected Docker operation ${operation}`);
    },
  };
}

async function queuedFixture(engine, onCapacity, { keepOpen = false, mode = 'd3d12' } = {}) {
  const server = createServer({
    operatorRemotionGpuProbe: mode, backgroundRefresh: false, backends: {}, statusCache: {},
    remotionD3D12ProbeDependencies: {
      ...engine,
      async executeCommand(executable, args, options) {
        const result = await engine.executeCommand(executable, args, options);
        if (executable.endsWith('nvidia-smi.exe')) onCapacity?.(server);
        return result;
      },
      async takeLock(...args) {
        assert.ok([...server.jobManager.running.values()].some(job => job.resource === 'gpu' && job.model === 'remotion-d3d12-128-v1'));
        return engine.takeLock(...args);
      },
    },
  });
  try {
    const listening = new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    server.listen(0, '127.0.0.1');
    await listening;
    const deadline = performance.now() + 8000;
    while (performance.now() < deadline) {
      const status = server.operatorRemotionProbeStatus();
      if (status.termination_confirmed !== null) {
        if (status.termination_confirmed && !keepOpen) await server.prepareShutdown();
        return { status, server };
      }
      await delay(5);
    }
    assert.fail('Timed out waiting for the queued server fixture');
  } catch (error) {
    await server.prepareShutdown().catch(() => {});
    throw error;
  }
}

test('surfaceless variant reaches the GPU worker through the shared queue', async () => {
  const engine = fakeEngine();
  const execute = engine.executeCommand;
  const gpuEnvs = [];
  engine.executeCommand = async (executable, args, options) => {
    if (args.includes('create') && args.includes('--device')) gpuEnvs.push(args);
    return execute(executable, args, options);
  };
  const { status } = await queuedFixture(engine, undefined, { mode: 'd3d12-surfaceless' });
  assert.equal(status.termination_confirmed, true);
  assert.equal(status.mesa_surfaceless, true);
  assert.equal(gpuEnvs.length, 1);
  assert.ok(gpuEnvs[0].includes('LIBGL_ALWAYS_SOFTWARE=1'));
  assert.ok(gpuEnvs[0].includes('GALLIUM_DRIVER=d3d12'));
});

test('Mesa 25 variant uses the fixed candidate in the shared queue', async () => {
  assert.equal(operatorRemotionProbeMode('d3d12-mesa25'), 'd3d12-mesa25');
  await assert.rejects(runExperiment('--hardware', { mesa25: true }), { code: 'ERR_ASSERTION' });
  const engine = fakeEngine();
  const execute = engine.executeCommand;
  const gpuWorkers = [];
  engine.executeCommand = async (executable, args, options) => {
    if (args.includes('create') && args.includes('--device')) gpuWorkers.push(args);
    return execute(executable, args, options);
  };
  const { status } = await queuedFixture(engine, undefined, { mode: 'd3d12-mesa25' });
  assert.equal(status.termination_confirmed, true);
  assert.equal(status.mesa25, true);
  assert.equal(gpuWorkers.length, 1);
  assert.ok(gpuWorkers[0].includes(MESA25_DRIVER_IMAGE));
  assert.ok(!gpuWorkers[0].includes('LIBGL_ALWAYS_SOFTWARE=1'));
});

test('queued fixture refuses execution outside the shared JobManager reservation', async () => {
  const engine = fakeEngine();
  const report = await runQueuedD3D12Probe(DRIVER_IMAGE, { signal: new AbortController().signal }, engine);
  assert.deepEqual(report, { success: false, code: 'remotion_operator_configuration_required', termination_confirmed: true });
  assert.deepEqual(engine.started, []);
  assert.deepEqual(engine.released, []);
});

test('a separate JobManager cannot mint a server D3D12 session', async () => {
  const engine = fakeEngine();
  const jobManager = new JobManager();
  const probe = createStartupRemotionProbe({ jobManager, enabled: true, d3d12: true,
    imageId: DRIVER_IMAGE, approvedImageId: DRIVER_IMAGE, runProbe: (image, session) => runQueuedD3D12Probe(image, session, engine) });
  const status = await probe.start();
  assert.equal(status.outcome, 'configuration_required');
  assert.equal(status.termination_confirmed, true);
  assert.deepEqual(engine.started, []);
  assert.deepEqual(engine.released, []);
  assert.equal(jobManager.running.size, 0);
  await probe.close();
});

test('pinned worker or detail source refusal releases the real queue before any external start',
  { skip: process.platform !== 'win32' }, async () => {
    for (const [fileName, failure] of [
      ['probe.cjs', 'missing'], ['probe.cjs', 'mismatch'],
      ['egl-diagnostic-primitives.cjs', 'missing'], ['egl-diagnostic-primitives.cjs', 'mismatch'],
    ]) {
      const sourcePath = path.resolve(__dirname, '../sandbox/remotion-d3d12', fileName);
      const originalRead = fs.readFileSync;
      const engine = fakeEngine();
      const originalExecute = engine.executeCommand;
      let commands = 0, server;
      engine.executeCommand = (...args) => { commands++; return originalExecute(...args); };
      fs.readFileSync = function (file, ...args) {
        if (typeof file === 'string' && path.resolve(file) === sourcePath) {
          if (failure === 'missing') throw Object.assign(new Error('private pathname'), { code: 'ENOENT' });
          return `${originalRead.call(this, file, ...args)}\n// changed`;
        }
        return originalRead.call(this, file, ...args);
      };
      try {
        const result = await queuedFixture(engine, undefined, { keepOpen: true });
        server = result.server;
        assert.equal(result.status.outcome, 'configuration_required');
        assert.equal(result.status.termination_confirmed, true);
        assert.equal(result.status.execution_scope, 'relay_queue_shared_gpu');
        assert.equal(commands, 0);
        assert.deepEqual(engine.started, []);
        assert.deepEqual(engine.released, []);
        assert.equal(engine.containers.size, 0);
        assert.ok(!JSON.stringify(result.status).includes('private pathname'));
        const next = server.jobManager.enqueue({ resource: 'gpu', provider: 'local-upscale' },
          () => ({ success: true, termination_confirmed: true }));
        assert.equal((await next.promise).success, true, 'A verified no-start must not quarantine the GPU lane.');
      } finally {
        fs.readFileSync = originalRead;
        if (server) await server.prepareShutdown();
      }
    }
  });

test('queued fixture uses fresh NVIDIA capacity without enumerating foreign workloads', { skip: process.platform !== 'win32' }, async () => {
  const engine = fakeEngine({ foreignMount: true });
  const { status } = await queuedFixture(engine);
  assert.deepEqual(engine.started, ['cpu', 'driver-cpu', 'gpu', 'verify']);
  assert.deepEqual(engine.events, ['gpu-inspect', 'gpu-capacity', 'gpu-start']);
  assert.equal(status.outcome, 'passed');
  assert.equal(status.execution_scope, 'relay_queue_shared_gpu');
  assert.equal(status.host_exclusivity, 'unverified');
  assert.equal(status.publication_approved, false);
  assert.equal(status.mesa_surfaceless, undefined);
  assert.equal(status.capacity_check.reason, 'sufficient');
  assert.equal(status.capacity_check.samples, 1);
  assert.deepEqual(engine.released, [true]);
  assert.equal(engine.containers.size, 0);
});

test('queued fixture retries a short load peak while keeping the GPU queue reserved', { skip: process.platform !== 'win32' }, async () => {
  const engine = fakeEngine({ gpuOutput: [
    '0, NVIDIA GeForce RTX 3060, 12288, 8000, 4096, 26',
    '0, NVIDIA GeForce RTX 3060, 12288, 8000, 4096, 25',
  ] });
  let nextJob;
  const { status } = await queuedFixture(engine, server => {
    if (nextJob) return;
    nextJob = server.jobManager.enqueue({ resource: 'gpu' }, () => {
      assert.equal(engine.containers.size, 0);
      assert.deepEqual(engine.released, [true]);
      return { success: true, termination_confirmed: true };
    });
    assert.ok(server.jobManager.queue.some(job => job.id === nextJob.id));
  });
  assert.equal((await nextJob.promise).success, true);
  assert.equal(status.outcome, 'passed');
  assert.equal(status.capacity_check.reason, 'sufficient');
  assert.equal(status.capacity_check.samples, 2);
  assert.deepEqual(engine.events, ['gpu-inspect', 'gpu-capacity', 'gpu-capacity', 'gpu-start']);
});

test('queued fixture projects only categorized renderer evidence on hardware refusal', { skip: process.platform !== 'win32' }, async () => {
  const privateValue = 'https://private.invalid/local-file-and-device-id';
  const engine = fakeEngine({ gpuChecks: {
    accepted: false, failure: privateValue,
    renderer_check: { stage: 'pre_render', outcome: 'rejected', raw_output: privateValue,
      egl: { stage: 'complete', outcome: 'passed', renderer: 'nvidia_d3d12', readback: 'passed', raw_gl: privateValue },
      before: { step: 'complete', cdp: 'llvmpipe', webgl: privateValue, webgl2: 'context_unavailable',
        flags: 'expected', readback: 'unavailable', hardware_address: privateValue },
      after: { step: privateValue, cdp: 'nvidia_d3d12' } },
  } });
  const { status } = await queuedFixture(engine);
  assert.equal(status.outcome, 'hardware_unavailable');
  assert.equal(status.termination_confirmed, true);
  assert.equal(status.publication_approved, false);
  assert.deepEqual(status.renderer_check, { stage: 'pre_render', outcome: 'rejected',
    egl: { stage: 'complete', outcome: 'passed', renderer: 'nvidia_d3d12', readback: 'passed' }, before: { step: 'complete',
    cdp: 'llvmpipe', webgl2: 'context_unavailable', flags: 'expected', readback: 'unavailable' } });
  assert.ok(!JSON.stringify(status).includes(privateValue));
  assert.deepEqual(engine.started, ['cpu', 'driver-cpu', 'gpu']);
  assert.deepEqual(engine.released, [true]);
  assert.equal(engine.containers.size, 0);
});

test('queued fixture stops after the bounded capacity window if load or VRAM remain insufficient', { skip: process.platform !== 'win32' }, async () => {
  await Promise.all(['0, NVIDIA GeForce RTX 3060, 12288, 8100, 4095, 25',
    '0, NVIDIA GeForce RTX 3060, 12288, 8000, 4096, 26'].map(async gpuOutput => {
    const engine = fakeEngine({ gpuOutput });
    const { status } = await queuedFixture(engine);
    assert.equal(status.outcome, 'gpu_capacity_insufficient');
    assert.equal(status.capacity_check.reason, 'insufficient');
    assert.equal(status.capacity_check.samples, engine.capacityTimeouts.length);
    assert.ok(engine.capacityTimeouts.length > 1 && engine.capacityTimeouts.length <= 5);
    assert.ok(engine.capacityTimeouts.every(timeout => timeout >= 1000), 'An undersized tail budget must not launch another query.');
    assert.ok(engine.capacityTimeouts.at(-1) < 3000, 'Late measurements are bounded by the remaining capacity window.');
    assert.deepEqual(engine.started, ['cpu', 'driver-cpu']);
    assert.deepEqual(engine.released, [true]);
    assert.equal(engine.containers.size, 0);
  }));
});

test('queued fixture rejects unavailable or invalid capacity without retrying', { skip: process.platform !== 'win32' }, async () => {
  const cases = [
    { gpuOutput: '0, NVIDIA GeForce RTX 3060, 12288, 10, [N/A], 6', outcome: 'gpu_capacity_unverified', reason: 'parse' },
    { gpuOutput: '0, NVIDIA GeForce RTX 3060, 100, 8000, 4096, 25', outcome: 'gpu_capacity_unverified', reason: 'parse' },
    { gpuOutput: '0, NVIDIA GeForce RTX 3060, 12288, 50, 9000, 101', outcome: 'gpu_capacity_unverified', reason: 'parse' },
    { gpuOutput: '0, NVIDIA GeForce RTX 4090, 12288, 50, 9000, 0', outcome: 'gpu_capacity_unverified', reason: 'adapter' },
    { gpuOutput: '1, NVIDIA GeForce RTX 3060, 12288, 50, 9000, 0', outcome: 'gpu_capacity_unverified', reason: 'adapter' },
    { gpuOutput: '0, NVIDIA GeForce RTX 3060, 12288, 5, 9000, 0\n1, NVIDIA GeForce RTX 3060, 12288, 5, 9000, 0',
      outcome: 'gpu_capacity_unverified', reason: 'adapter' },
    { gpuStatus: { ok: false, status: 1 }, outcome: 'gpu_capacity_unverified', reason: 'nonzero' },
    { gpuStatus: { ok: false, status: null, reason: 'timeout' }, outcome: 'gpu_capacity_unverified', reason: 'timeout' },
    { gpuStatus: { ok: false, status: null, reason: 'spawn_failed' }, outcome: 'gpu_capacity_unverified', reason: 'unavailable' },
    { unverifiedImage: true, outcome: 'image_unverified' },
  ];
  for (const entry of cases) {
    const engine = fakeEngine(entry);
    const { status } = await queuedFixture(engine);
    assert.equal(status.outcome, entry.outcome);
    if (entry.unverifiedImage) assert.equal(status.capacity_check, undefined);
    else {
      assert.equal(status.capacity_check.reason, entry.reason);
      assert.equal(status.capacity_check.samples, 1);
      assert.ok(Number.isInteger(status.capacity_check.elapsed_ms) && status.capacity_check.elapsed_ms >= 0 && status.capacity_check.elapsed_ms <= 6000);
    }
    assert.equal(engine.capacityTimeouts.length, entry.unverifiedImage ? 0 : 1);
    assert.deepEqual(engine.started, entry.unverifiedImage ? [] : ['cpu', 'driver-cpu']);
    assert.deepEqual(engine.released, [true]);
    assert.equal(engine.containers.size, 0);
  }
});

test('queued fixture rejects a sufficient GPU sample that arrives after its measurement deadline', { skip: process.platform !== 'win32' }, async () => {
  const engine = fakeEngine({ lateGpuSample: true });
  const { status } = await queuedFixture(engine);
  assert.equal(status.outcome, 'gpu_capacity_unverified');
  assert.equal(status.capacity_check.reason, 'stale');
  assert.equal(status.capacity_check.samples, 1);
  assert.deepEqual(engine.events, ['gpu-inspect', 'gpu-capacity']);
  assert.deepEqual(engine.started, ['cpu', 'driver-cpu']);
  assert.deepEqual(engine.released, [true]);
  assert.equal(engine.containers.size, 0);
});

test('queued fixture aborts capacity retry on shutdown and cleans up before releasing', { skip: process.platform !== 'win32' }, async () => {
  const engine = fakeEngine({ gpuOutput: '0, NVIDIA GeForce RTX 3060, 12288, 8000, 4096, 26' });
  let shutdown;
  const { status } = await queuedFixture(engine, server => {
    shutdown = delay(100).then(() => server.prepareShutdown());
  });
  await shutdown;
  assert.equal(status.outcome, 'cancelled');
  assert.equal(status.capacity_check.reason, 'cancelled');
  assert.equal(status.capacity_check.samples, 1);
  assert.deepEqual(engine.events, ['gpu-inspect', 'gpu-capacity']);
  assert.deepEqual(engine.started, ['cpu', 'driver-cpu']);
  assert.deepEqual(engine.released, [true]);
  assert.equal(engine.containers.size, 0);
});

test('queued fixture quarantines an unconfirmed NVIDIA-SMI exit even after removing its containers', { skip: process.platform !== 'win32' }, async () => {
  const engine = fakeEngine({ gpuStatus: { ok: false, closed: false, status: null, reason: 'timeout' } });
  const { status, server } = await queuedFixture(engine);
  const shutdown = assert.rejects(server.prepareShutdown(), { code: 'REMOTION_OPERATOR_GPU_SHUTDOWN_UNCONFIRMED' });
  assert.equal(status.outcome, 'quarantined');
  assert.equal(status.termination_confirmed, false);
  assert.equal(status.capacity_check.reason, 'timeout');
  assert.equal(status.capacity_check.samples, 1);
  assert.deepEqual(engine.events, ['gpu-inspect', 'gpu-capacity']);
  assert.deepEqual(engine.started, ['cpu', 'driver-cpu']);
  assert.equal(engine.containers.size, 0);
  assert.deepEqual(engine.released, [false]);
  const [reservation] = server.jobManager.running.values();
  assert.equal(reservation.resource, 'gpu');
  assert.equal(reservation.status, 'quarantined');
  await shutdown;
});

test('queued fixture keeps the shared slot after an unconfirmed Docker mutation', { skip: process.platform !== 'win32' }, async () => {
  const engine = fakeEngine({ interrupt: new AbortController() });
  const { status, server } = await queuedFixture(engine);
  const shutdown = assert.rejects(server.prepareShutdown(), { code: 'REMOTION_OPERATOR_GPU_SHUTDOWN_UNCONFIRMED' });
  assert.deepEqual(engine.events, ['gpu-inspect', 'gpu-capacity', 'gpu-start']);
  assert.equal(status.outcome, 'quarantined');
  assert.equal(status.termination_confirmed, false);
  const [reservation] = server.jobManager.running.values();
  assert.equal(reservation.resource, 'gpu');
  assert.equal(reservation.status, 'quarantined');
  await shutdown;
  assert.deepEqual(engine.released, [false]);
  assert.equal(engine.containers.size, 0);
});

test('standalone fixture retains foreign mount guard, exact image pin and separate CPU verification', async () => {
  for (const variant of [{ foreignMount: true }, { unverifiedImage: true }, {}]) {
    const engine = fakeEngine(variant);
    const report = await runExperiment('--hardware', engine, 'relay_queue_shared_gpu');
    const expected = variant.foreignMount ? ['cpu', 'driver-cpu'] : variant.unverifiedImage ? [] : ['cpu', 'driver-cpu', 'gpu', 'verify'];
    assert.deepEqual(engine.started, expected);
    assert.equal(report.failure_code, variant.foreignMount ? 'remotion_gpu_coexistence_unverified' :
      variant.unverifiedImage ? 'remotion_operator_image_unverified' : undefined);
    assert.equal(report.hardware_acceptance, !variant.foreignMount && !variant.unverifiedImage);
    assert.equal(report.cleanup.containers_absent, true);
    assert.deepEqual(engine.released, [true]);
    assert.equal(engine.containers.size, 0);
  }
});

test('driver CPU inventory checks both image IDs and driver bytes without requesting a device', async () => {
  const engine = fakeEngine({ foreignMount: true });
  const report = await runExperiment('--driver-cpu-only', engine);
  assert.deepEqual(engine.started, ['cpu', 'driver-cpu']);
  assert.deepEqual(report.driver_image_pins, DRIVER_PINS);
  assert.deepEqual(report.boundaries['driver-cpu'].devices, []);
  assert.deepEqual(engine.released, []);
  assert.equal(report.cleanup.containers_absent, true);
  assert.equal(report.hardware_acceptance, false);
});

test('ambiguous container ownership is never removed and interruption retains quarantine', async () => {
  const collision = fakeEngine({ foreignCollision: true });
  const conflict = await runExperiment('--hardware', collision);
  assert.deepEqual(collision.started, ['cpu', 'driver-cpu']);
  assert.equal(collision.containers.size, 1);
  assert.equal(conflict.cleanup.containers_absent, false);
  assert.deepEqual(collision.released, [false]);

  const interrupt = new AbortController();
  const engine = fakeEngine({ interrupt });
  const report = await runExperiment('--hardware', { ...engine, signal: interrupt.signal });
  assert.deepEqual(engine.started, ['cpu', 'driver-cpu', 'gpu']);
  assert.equal(report.hardware_acceptance, false);
  assert.equal(report.cleanup.daemon_mutations_confirmed, false);
  assert.equal(report.cleanup.containers_absent, true);
  assert.deepEqual(engine.released, [false]);
});

test('Windows maintenance lock prevents replacement and releases only the owned file', { skip: process.platform !== 'win32' }, async () => {
  // Windows CI can provide TEMP as an 8.3 alias. The lock compares the
  // supplied path against the canonical path of its open handle.
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'relay-lock-test-'));
  const owner = 'relay-remotion-d3d12-' + '1'.repeat(36);
  const secondOwner = 'relay-remotion-d3d12-' + '2'.repeat(36);
  const file = path.join(dir, 'lock');
  const renamed = path.join(dir, 'replaced');
  let lock;
  try {
    lock = await acquireMaintenanceLock(owner, file);
    assert.equal(lock.held, true);
    assert.throws(() => fs.renameSync(file, renamed));
    await assert.rejects(acquireMaintenanceLock(secondOwner, file), /maintenance lock unavailable/);
    assert.equal(await lock.finish(true), true);
    assert.ok(!fs.existsSync(file));

    lock = await acquireMaintenanceLock(owner, file);
    assert.equal(await lock.finish(false), false);
    assert.equal(fs.readFileSync(file, 'utf8'), owner + '\n');
    await assert.rejects(acquireMaintenanceLock(secondOwner, file), /maintenance lock unavailable/);
    assert.equal(fs.readFileSync(file, 'utf8'), owner + '\n');
  } finally {
    if (lock?.held) await lock.finish(true);
    if (fs.existsSync(file)) fs.unlinkSync(file);
    if (fs.existsSync(renamed)) fs.unlinkSync(renamed);
    fs.rmdirSync(dir);
  }
});

test('Windows machine-wide lock admission preserves a legacy per-user quarantine', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-legacy-lock-test-'));
  const file = path.join(dir, 'relay-remotion-d3d12-maintenance.lock');
  try {
    const owner = 'relay-remotion-d3d12-' + '3'.repeat(36);
    fs.writeFileSync(file, owner + '\n', { flag: 'wx' });
    const location = require.resolve('../src/remotion-d3d12-lock');
    const script = `
      const assert = require('node:assert/strict');
      const { acquireMaintenanceLock } = require(${JSON.stringify(location)});
      assert.rejects(acquireMaintenanceLock(${JSON.stringify(owner)}), /legacy maintenance lock requires supervised recovery/)
        .catch(error => { console.error(error.message); process.exitCode = 1; });
    `;
    const result = await runBounded(process.execPath, ['-e', script], { env: { ...process.env, TEMP: dir, TMP: dir } });
    assert.ok(result.ok, result.stderr);
    assert.equal(fs.readFileSync(file, 'utf8'), owner + '\n');
  } finally {
    fs.unlinkSync(file);
    fs.rmdirSync(dir);
  }
});

test('Windows maintenance lock will not delete a foreign hardlink or follow a substituted junction', { skip: process.platform !== 'win32' }, async t => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'relay-lock-path-test-'));
  const owner = 'relay-remotion-d3d12-' + '2'.repeat(36);
  const target = path.join(dir, 'target');
  const outside = path.join(target, 'lock');
  const junction = path.join(dir, 'junction');
  const hardlink = path.join(dir, 'hardlink');
  fs.mkdirSync(target);
  fs.writeFileSync(outside, 'foreign file');
  try {
    fs.linkSync(outside, hardlink);
    await assert.rejects(acquireMaintenanceLock(owner, hardlink), /maintenance lock unavailable/);
    assert.equal(fs.readFileSync(hardlink, 'utf8'), 'foreign file');
    try {
      fs.symlinkSync(target, junction, 'junction');
    } catch (error) {
      if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
      t.diagnostic('Junction creation denied by the test environment');
      return;
    }
    await assert.rejects(acquireMaintenanceLock(owner, path.join(junction, 'lock')), /maintenance lock unavailable/);
    await assert.rejects(acquireMaintenanceLock(owner, path.join(junction, 'new-lock')), /maintenance lock unavailable/);
    assert.ok(!fs.existsSync(path.join(target, 'new-lock')));
    assert.equal(fs.readFileSync(outside, 'utf8'), 'foreign file');
  } finally {
    if (fs.existsSync(hardlink)) fs.unlinkSync(hardlink);
    if (fs.existsSync(junction)) fs.unlinkSync(junction);
    fs.unlinkSync(outside);
    fs.rmdirSync(target);
    fs.rmdirSync(dir);
  }
});

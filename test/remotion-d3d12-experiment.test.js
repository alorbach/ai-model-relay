'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { containerArgs, inspectBoundary, pinnedSource, maintenanceSnapshot, safeDockerMounts, relaySnapshotScript } = require('../scripts/remotion-d3d12-experiment');
const { runBounded, cleanupNamed } = require('../scripts/remotion-d3d12-runtime');
const { acquireMaintenanceLock } = require('../scripts/remotion-d3d12-lock');
const { accepted, verifyPixels, IMAGE } = require('../sandbox/remotion-d3d12/probe.cjs');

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
  const verify = value => inspectBoundary(value, 'staging', '', false, false, IMAGE, true);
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
    [pscustomobject]@{Name='AI Model Relay.exe'; CommandLine='irrelevant'}
    [pscustomobject]@{Name='node.exe'; CommandLine='node C:\scratch\server.js'}
    [pscustomobject]@{Name='node.exe'; CommandLine='node C:\scratch\serverXjs'}
    [pscustomobject]@{Name='notepad.exe'; CommandLine='notepad'}
  }
  function Get-NetTCPConnection {
    [pscustomobject]@{LocalPort=8765}
    [pscustomobject]@{LocalPort=9164}
  }
  `;
  const command = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = await runBounded(command, ['-NoProfile', '-NonInteractive', '-Command', fixtures + relaySnapshotScript]);
  assert.ok(result.ok, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.toString('utf8')), { relay_candidates: 2, default_port_listeners: 1 });
});

test('Windows maintenance lock prevents replacement and releases only the owned file', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-lock-test-'));
  const owner = 'relay-remotion-d3d12-' + '1'.repeat(36);
  const file = path.join(dir, 'lock');
  const renamed = path.join(dir, 'replaced');
  let lock;
  try {
    lock = await acquireMaintenanceLock(file, owner);
    assert.equal(lock.held, true);
    assert.throws(() => fs.renameSync(file, renamed));
    await assert.rejects(acquireMaintenanceLock(file, owner), /maintenance lock unavailable/);
    assert.equal(await lock.finish(true), true);
    assert.ok(!fs.existsSync(file));

    lock = await acquireMaintenanceLock(file, owner);
    assert.equal(await lock.finish(false), false);
    assert.equal(fs.readFileSync(file, 'utf8'), owner + '\n');
    await assert.rejects(acquireMaintenanceLock(file, owner), /maintenance lock unavailable/);
    assert.equal(fs.readFileSync(file, 'utf8'), owner + '\n');
  } finally {
    if (lock?.held) await lock.finish(true);
    if (fs.existsSync(file)) fs.unlinkSync(file);
    if (fs.existsSync(renamed)) fs.unlinkSync(renamed);
    fs.rmdirSync(dir);
  }
});

test('Windows maintenance lock will not delete a foreign hardlink or follow a substituted junction', { skip: process.platform !== 'win32' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-lock-path-test-'));
  const owner = 'relay-remotion-d3d12-' + '2'.repeat(36);
  const target = path.join(dir, 'target');
  const outside = path.join(target, 'lock');
  const junction = path.join(dir, 'junction');
  const hardlink = path.join(dir, 'hardlink');
  fs.mkdirSync(target);
  fs.writeFileSync(outside, 'foreign file');
  try {
    fs.linkSync(outside, hardlink);
    await assert.rejects(acquireMaintenanceLock(hardlink, owner), /maintenance lock unavailable/);
    assert.equal(fs.readFileSync(hardlink, 'utf8'), 'foreign file');
    try {
      fs.symlinkSync(target, junction, 'junction');
    } catch (error) {
      if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
      t.diagnostic('Junction creation denied by the test environment');
      return;
    }
    await assert.rejects(acquireMaintenanceLock(path.join(junction, 'lock'), owner), /maintenance lock unavailable/);
    await assert.rejects(acquireMaintenanceLock(path.join(junction, 'new-lock'), owner), /maintenance lock unavailable/);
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

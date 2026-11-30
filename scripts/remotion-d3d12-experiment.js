'use strict';

// Fixed local experiment for the owned synthetic fixture and pinned image.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { daemonMutationUncertain, tar } = require('./remotion-registry-network-acceptance');
const { runBounded, cleanupNamed } = require('./remotion-d3d12-runtime');
const { acquireMaintenanceLock } = require('./remotion-d3d12-lock');

const IMAGE = 'sha256:90103e6dcd76f1540bc29df037e66cf28bdff97e2bd6556446a405b5dcbd60c3';
const ADAPTER = 'NVIDIA GeForce RTX 3060';
const MAX_VIDEO = 512 * 1024;
const DRIVER_PINS = Object.freeze({
  '/usr/lib/wsl/lib/libd3d12.so': 'b3d78d409a4dbbe8612551fc0c0d746d3e58d7997ee7eba78ce1064d77cfa8c3',
  '/usr/lib/wsl/lib/libd3d12core.so': 'a4104a2022932d8e6c714f103ebd89db1c5bdbf36fe92151c88d3d93d4e3894d',
  '/usr/lib/wsl/lib/libdxcore.so': '83d1671a839bcf71709349e77cd68341515df2e63080765618876996a0f4190c',
  '/usr/lib/wsl/drivers/nv_dispi.inf_amd64_da865124972e1f80/libnvwgf2umx.so': '5b9bc430cd506c2c0e75e3168617dd5703825b0540db5b0b2f5b713683628b74',
});

const DOCKER = 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe';
const HOST = 'npipe:////./pipe/dockerDesktopLinuxEngine';
const DXG = '/dev/dxg';
const SOURCE = path.resolve(__dirname, '../sandbox/remotion-d3d12/probe.cjs');
const WORKER_SHA = 'f753355b016d455a9aced6950a9b076b382bb3401ca9e121f6ea707b348c3ea5';
const DRIVER_IMAGE = 'sha256:a466b32897ab54bdd3af50b0d962fdbbdfe5f0728ab8da096ed7dcf9b5ecfeb4';
const SYSTEM = 'C:\\Windows\\System32';
const WSL = path.join(SYSTEM, 'wsl.exe');
const NVIDIA = path.join(SYSTEM, 'nvidia-smi.exe');
const POWERSHELL = path.join(SYSTEM, 'WindowsPowerShell/v1.0/powershell.exe');
const MAINTENANCE = '--confirm-relay-offline-and-gpu-maintenance';
const hash = value => createHash('sha256').update(value).digest('hex');
const TMPFS = '/tmp:rw,nosuid,nodev,size=2g,mode=1777';
const IMAGE_ENV = ['PATH', 'NODE_VERSION', 'YARN_VERSION', 'HOME', 'XDG_CACHE_HOME', 'NVIDIA_DRIVER_CAPABILITIES'];
const baseEnv = ['NVIDIA_VISIBLE_DEVICES=void'];
const gpuEnv = ['EGL_PLATFORM=surfaceless', 'GALLIUM_DRIVER=d3d12', `MESA_D3D12_DEFAULT_ADAPTER_NAME=${ADAPTER}`,
  'LD_LIBRARY_PATH=/usr/lib/wsl/lib'];

function containerArgs(name, worker, gpu, interactive = false, image = IMAGE) {
  const args = ['container', 'create', '--name', name, '--pull', 'never', '--no-healthcheck', '--runtime', 'runc', '--network', 'none',
    '--ipc', 'private', '--cgroupns', 'private', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true',
    '--cpus', '2', '--memory', '5g', '--memory-swap', '5g', '--pids-limit', '256', '--shm-size', '128m', '--log-driver', 'none',
    '--ulimit', 'core=0', '--ulimit', 'fsize=536870912:536870912', '--tmpfs', TMPFS];
  if (interactive) args.push('--interactive');
  for (const entry of [...baseEnv, ...(gpu ? gpuEnv : [])]) args.push('--env', entry);
  if (gpu) args.push('--device', `${DXG}:${DXG}:rw`);
  return [...args, '--entrypoint', '/usr/local/bin/node', image, '-e', worker];
}

function inspectBoundary(inspection, name, worker, gpu, interactive, image = IMAGE, staging = false) {
  const { HostConfig: host, Config: config } = inspection;
  assert.equal(inspection.Name, `/${name}`);
  assert.equal(inspection.Image, image);
  assert.equal(inspection.State.Status, 'created');
  assert.equal(host.Runtime, 'runc');
  assert.equal(host.NetworkMode, 'none');
  assert.deepEqual(Object.keys(inspection.NetworkSettings.Networks), ['none']);
  assert.equal(host.IpcMode, 'private');
  assert.equal(host.CgroupnsMode, 'private');
  assert.equal(host.PidMode, '');
  assert.equal(host.ReadonlyRootfs, !staging);
  if (staging) assert.equal(inspection.State.StartedAt, '0001-01-01T00:00:00Z');
  assert.equal(host.Privileged, false);
  assert.deepEqual(host.CapDrop, ['ALL']);
  assert.deepEqual(host.SecurityOpt, ['no-new-privileges=true']);
  for (const key of ['CapAdd', 'Binds', 'DeviceRequests', 'DeviceCgroupRules', 'Links', 'GroupAdd', 'VolumesFrom', 'ExtraHosts']) {
    assert.ok(!host[key]?.length);
  }
  assert.ok(!Object.keys(host.PortBindings || {}).length && host.PublishAllPorts === false);
  assert.equal(host.NanoCpus, 2e9);
  assert.equal(host.Memory, 5 * 1024 ** 3);
  assert.equal(host.MemorySwap, host.Memory);
  assert.equal(host.PidsLimit, 256);
  assert.equal(host.ShmSize, 128 * 1024 ** 2);
  assert.equal(host.LogConfig.Type, 'none');
  assert.deepEqual(host.Ulimits.map(({ Name, Hard, Soft }) => [Name, Hard, Soft]), [['core', 0, 0], ['fsize', 536870912, 536870912]]);
  assert.equal(host.Tmpfs['/tmp'], TMPFS.split(':')[1]);
  assert.deepEqual(Object.keys(host.Tmpfs), ['/tmp']);
  assert.equal(config.User, '10001:10001');
  assert.deepEqual(config.Entrypoint, ['/usr/local/bin/node']);
  assert.deepEqual(config.Cmd, ['-e', worker]);
  assert.equal(config.OpenStdin, interactive);
  assert.ok(!Object.keys(config.Volumes || {}).length);
  const allowedEnv = [...IMAGE_ENV, ...baseEnv.map(setting => setting.split('=')[0]), ...gpuEnv.map(setting => setting.split('=')[0])];
  const env = new Map(config.Env.map(entry => [entry.split('=')[0], entry]));
  assert.equal(env.size, config.Env.length);
  assert.ok([...env.keys()].every(key => allowedEnv.includes(key)));
  for (const setting of baseEnv) assert.equal(env.get(setting.split('=')[0]), setting);
  for (const setting of gpuEnv) assert.equal(env.get(setting.split('=')[0]), gpu ? setting : undefined);

  assert.ok(!host.Mounts?.length && !inspection.Mounts.length);
  assert.deepEqual(host.Devices || [], gpu ? [{ PathOnHost: DXG, PathInContainer: DXG, CgroupPermissions: 'rw' }] : []);
  return { name, image: inspection.Image, runtime: host.Runtime, network: host.NetworkMode, user: config.User, read_only: host.ReadonlyRootfs,
    cap_drop: host.CapDrop, security_opt: host.SecurityOpt, privileged: host.Privileged, mounts: [], devices: host.Devices || [],
    ...(staging ? { state: inspection.State.Status, started_at: inspection.State.StartedAt } : {}) };
}

function pinnedSource(source) {
  const normalized = source.replace(/\r\n/g, '\n');
  assert.equal(hash(normalized), WORKER_SHA, 'experiment worker does not match reviewed digest');
  return normalized;
}

async function stageDriverImage(docker, execute, inspect, staging, tag, boundary) {
  const files = {};
  for (const [file, digest] of Object.entries(DRIVER_PINS)) {
    const fromWsl = (command, options) => execute(WSL, ['-d', 'docker-desktop', '-u', 'root', '--', ...command, file], options);
    const canonical = await fromWsl(['readlink', '-f']);
    assert.ok(canonical.ok && canonical.stdout.toString('utf8').trim() === file, `WSL driver path is not canonical: ${file}`);
    const status = await fromWsl(['stat', '-c', '%F']);
    assert.ok(status.ok && status.stdout.toString('utf8').trim() === 'regular file', `WSL driver path is not a regular file: ${file}`);
    const result = await fromWsl(['cat'], { stdoutLimit: 60 * 1024 ** 2 });
    assert.ok(result.ok && hash(result.stdout) === digest, `canonical WSL driver does not match reviewed digest: ${file}`);
    files[file.slice(1)] = result.stdout;
  }
  await docker(containerArgs(staging, '', false).filter(arg => arg !== '--read-only'));
  boundary.before_copy = inspectBoundary(await inspect(staging), staging, '', false, false, IMAGE, true);
  const context = tar(files);
  await docker(['container', 'cp', '-', `${staging}:/`], { input: context, timeout: 45000 });
  boundary.after_copy = inspectBoundary(await inspect(staging), staging, '', false, false, IMAGE, true);
  const commit = (await docker(['container', 'commit', '--no-pause', staging, tag], { timeout: 60000 })).stdout;
  assert.match(commit, /^sha256:[a-f0-9]{64}$/);
  assert.equal((await docker(['image', 'inspect', '--format', '{{.Id}}', tag])).stdout, commit);
  return { image: commit, context_sha256: hash(context) };
}

const relaySnapshotScript = String.raw`
$ErrorActionPreference = 'Stop'
$processes = @(Get-CimInstance -ClassName Win32_Process)
if ($processes.Count -eq 0) { throw 'process inventory unavailable' }
$relay = @($processes | Where-Object {
  $_.Name -match '^(AI Model Relay|ai-model-relay|electron)\.exe$' -or
  ($_.Name -eq 'node.exe' -and (!$_.CommandLine -or $_.CommandLine -match 'ai-model-relay|(?:^|[ /\\])(?:server|main)\.js(?:$|[ "])'))
})
$listeners = @(Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq 8765)
@{relay_candidates = $relay.Count; default_port_listeners = $listeners.Count} | ConvertTo-Json -Compress
`;

function safeDockerMounts(binds, declared, active) {
  const list = value => value === null || Array.isArray(value);
  const safePath = value => typeof value === 'string' && value.startsWith('/') && path.posix.normalize(value) === value &&
    !/^\/(?:$|dev(?:\/|$)|usr\/?$|usr\/lib\/?$|run\/?$|var\/?$|var\/run\/?$)/i.test(value) &&
    !/(?:libwsl|\/wsl(?:\/|$)|dxg|nvidia|docker\.sock)/i.test(value);
  if (![binds, declared, active].every(list) || binds?.length) return false;
  return [...(declared || []), ...(active || [])].every(mount =>
    mount?.Type === 'tmpfs' && !mount.Source && safePath(mount.Target || mount.Destination));
}

async function maintenanceSnapshot(docker, execute) {
  const snapshot = { checked_at: new Date().toISOString() };
  const relay = await execute(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', relaySnapshotScript]);
  assert.ok(relay.ok, 'Windows Relay process and listener snapshot unavailable');
  snapshot.relay = JSON.parse(relay.stdout.toString('utf8').trim());
  assert.deepEqual(snapshot.relay, { relay_candidates: 0, default_port_listeners: 0 }, 'stop Relay gracefully and keep it stopped during GPU maintenance');

  const runningWsl = await execute(WSL, ['--list', '--running', '--quiet']);
  assert.ok(runningWsl.ok, 'running WSL distribution snapshot unavailable');
  assert.deepEqual(runningWsl.stdout.toString('utf16le').replace(/^\uFEFF/, '').trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean),
    ['docker-desktop'], 'another WSL distribution is active');
  snapshot.other_wsl_distributions = 0;

  const running = (await docker(['container', 'ls', '--quiet', '--no-trunc'])).stdout.split(/\r?\n/).filter(Boolean);
  assert.ok(running.length <= 128 && running.every(id => /^[a-f0-9]{64}$/.test(id)), 'Docker workload snapshot unavailable');
  if (running.length) {
    const fields = ['.HostConfig.DeviceRequests', '.HostConfig.Devices', '.HostConfig.DeviceCgroupRules', '.HostConfig.Runtime',
      '.HostConfig.Privileged', '.HostConfig.Binds', '.HostConfig.Mounts', '.Mounts'];
    const format = fields.map(field => `{{json ${field}}}`).join('\t');
    const output = (await docker(['container', 'inspect', '--format', format, ...running])).stdout.split(/\r?\n/);
    assert.equal(output.length, running.length, 'Docker workload snapshot changed during check');
    for (const row of output) {
      const values = row.split('\t');
      assert.equal(values.length, fields.length);
      const [requests, devices, rules, runtime, privileged, binds, declared, active] = values.map(value => JSON.parse(value));
      const empty = value => value === null || (Array.isArray(value) && !value.length);
      assert.ok([requests, devices, rules].every(empty) && runtime === 'runc' && privileged === false && safeDockerMounts(binds, declared, active),
        'another running Docker workload may access GPUs');
    }
  }
  snapshot.gpu_docker_workloads = 0;

  const processes = await execute(NVIDIA, ['--query-compute-apps=pid', '--format=csv,noheader,nounits']);
  assert.ok(processes.ok && !processes.stdout.toString('utf8').trim(), 'NVIDIA compute activity is present or its status is unavailable');
  const utilization = await execute(NVIDIA, ['--query-gpu=name,utilization.gpu', '--format=csv,noheader,nounits']);
  assert.ok(utilization.ok && utilization.stdout.toString('utf8').trim() === `${ADAPTER}, 0`, 'NVIDIA utilization is nonzero or its status is unavailable');
  snapshot.nvidia = { adapter: ADAPTER, compute_processes: 0, utilization_percent: 0 };
  snapshot.confirmed_at = new Date().toISOString();
  assert.ok(Date.parse(snapshot.confirmed_at) - Date.parse(snapshot.checked_at) <= 15000, 'GPU maintenance snapshot expired');
  return snapshot;
}

async function main(mode, confirmation) {
  assert.equal(process.platform, 'win32');
  assert.ok(['--cpu-only', '--prepare-driver-image', '--hardware'].includes(mode));
  const gpu = mode === '--hardware';
  const prepare = mode === '--prepare-driver-image';
  assert.equal(confirmation, gpu ? MAINTENANCE : undefined, 'explicit GPU maintenance confirmation required');
  if (gpu) assert.match(DRIVER_IMAGE, /^sha256:[a-f0-9]{64}$/, 'reviewed driver image pin missing');
  const source = pinnedSource(fs.readFileSync(SOURCE, 'utf8'));
  const prefix = `relay-remotion-d3d12-${randomUUID()}`;
  const config = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  const quarantine = path.join(os.tmpdir(), 'relay-remotion-d3d12-maintenance.lock');
  let maintenanceLock, tag;
  const owned = [];
  const signalController = new AbortController();
  const signals = ['SIGINT', 'SIGTERM'];
  const handlers = signals.map(signal => () => signalController.abort(signal));
  for (const [index, signal] of signals.entries()) process.on(signal, handlers[index]);
  const report = { started_at: new Date().toISOString(), mode, image_id: IMAGE, deployment_gate: 'closed',
    probe_source_sha256: hash(source), commands: [], boundaries: {}, hardware_acceptance: false };

  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: os.tmpdir(), TMP: os.tmpdir() };
  const execute = (executable, args, options) => runBounded(executable, args, { env, signal: signalController.signal, ...options });
  async function docker(args, { required = true, clean = false, ...options } = {}) {
    const { ok, reason, closed, status, stdout, stderr } = await execute(DOCKER, ['--config', config, '--host', HOST, ...args],
      { ...options, ...(clean ? { signal: undefined } : {}) });
    const operation = args.slice(0, 2).join(' ');
    report.commands.push({ operation, status, reason, closed,
      daemon_mutation_uncertain: reason !== 'interrupted_before_spawn' && daemonMutationUncertain(args, reason, closed),
      ...(ok ? {} : { diagnostic: stderr.trim().slice(0, 1500) }) });
    if (!ok && required) throw new Error(`docker-${operation.replaceAll(' ', '-')}-failed`);
    return { ok, stdout: stdout.toString('utf8').trim() };
  }

  const inventory = (name, clean = false) => docker(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}'], { required: !clean, clean });
  const imageInventory = (name, clean = false) => docker(['image', 'ls', '--filter', `reference=${name}`, '--format', '{{.ID}}'], { required: !clean, clean });
  const inspect = async name => JSON.parse((await docker(['container', 'inspect', name])).stdout)[0];
  async function claimContainer(name) {
    assert.equal((await inventory(name)).stdout, '');
    owned.push(name);
  }
  async function runWorker(role, expression, withDevice, input, timeout = 20000, image = IMAGE) {
    const name = `${prefix}-${role}`;
    await claimContainer(name);
    const worker = `${source}\nPromise.resolve().then(() => ${expression}).then(report => process.stdout.write(JSON.stringify(report) + '\\n')).catch(error => {process.stderr.write(String(error.message).slice(0, 1500) + '\\n'); process.exitCode = 1;});`;
    const interactive = Buffer.isBuffer(input);
    await docker(containerArgs(name, worker, withDevice, interactive, image));
    report.boundaries[role] = inspectBoundary(await inspect(name), name, worker, withDevice, interactive, image);
    if (withDevice) {
      report.maintenance = await maintenanceSnapshot(docker, execute);
      assert.ok(maintenanceLock?.held, 'maintenance lock helper exited before worker start');
    }
    const original = (await docker(['container', 'start', '--attach', ...(interactive ? ['--interactive'] : []), name], { input, timeout })).stdout;
    const inspectionAfter = await inspect(name);
    assert.equal(inspectionAfter.State.Status, 'exited');
    assert.equal(inspectionAfter.State.ExitCode, 0);
    return JSON.parse(original.split(/\r?\n/).at(-1));
  }

  try {
    if (gpu || prepare) maintenanceLock = await acquireMaintenanceLock(quarantine, prefix);
    assert.equal((await docker(['image', 'inspect', '--format', '{{.Id}}', IMAGE])).stdout, IMAGE);
    report.runtime = (await docker(['version', '--format', '{{.Server.Version}}'])).stdout;
    report.cpu = await runWorker('cpu', `(() => {workerBoundary(false); return {
      mesa_d3d12_present: fs.statSync('/usr/lib/x86_64-linux-gnu/dri/d3d12_dri.so').isFile(),
      chromium: spawnSync('/usr/bin/chromium', ['--version'], {encoding: 'utf8', timeout: 5000}).stdout?.trim(),
      verifier_executables: ['ffmpeg', 'ffprobe'].every(name => spawnSync(COMPOSITOR + '/' + name, ['-version'], {timeout: 5000}).status === 0)};})()`, false);
    assert.ok(report.cpu.mesa_d3d12_present && report.cpu.chromium && report.cpu.verifier_executables);

    if (prepare) {
      const candidate = `${prefix}:drivers`;
      assert.equal((await imageInventory(candidate)).stdout, '');
      tag = candidate;
      const staging = `${prefix}-staging`;
      await claimContainer(staging);
      const stagingBoundary = {};
      report.boundaries.staging = stagingBoundary;
      const { image, context_sha256 } = await stageDriverImage(docker, execute, inspect, staging, tag, stagingBoundary);
      report.driver_image_id = image;
      report.context_sha256 = context_sha256;
      report.driver_image_pins = await runWorker('driver-cpu', 'workerBoundary(false, true)', false, undefined, 20000, image);
      assert.deepEqual(report.driver_image_pins, DRIVER_PINS);
    }

    if (gpu) {
      assert.equal((await docker(['image', 'inspect', '--format', '{{.Id}}', DRIVER_IMAGE])).stdout, DRIVER_IMAGE);
      report.driver_image_id = DRIVER_IMAGE;
      report.driver_image_pins = await runWorker('driver-cpu', 'workerBoundary(false, true)', false, undefined, 20000, DRIVER_IMAGE);
      assert.deepEqual(report.driver_image_pins, DRIVER_PINS);
      const { media, ...checks } = await runWorker('gpu', 'probe()', true, undefined, 180000, DRIVER_IMAGE);
      report.gpu = checks;
      if (!checks.accepted) throw new Error(checks.failure || 'hardware-webgl-required');
      assert.equal(typeof media, 'string');
      const bytes = Buffer.from(media, 'base64');
      assert.ok(bytes.length >= 32 && bytes.length <= MAX_VIDEO && bytes.toString('base64') === media);
      report.artifact = await runWorker('verify', 'verifyVideo()', false, bytes, 40000);
      assert.equal(report.artifact.sha256, hash(bytes));
    }
  } catch (error) {
    report.failure = String(error.message).slice(0, 2000);
  } finally {
    const cleanup = { required: false, clean: true };
    const pending = await cleanupNamed(owned, name => inventory(name, true), name => docker(['container', 'rm', '--force', name], cleanup));
    const retained = prepare && tag && !report.failure && !signalController.signal.aborted && !pending.length &&
      report.commands.every(command => command.closed && !command.daemon_mutation_uncertain);
    const imagePending = await cleanupNamed(tag && !retained ? [tag] : [], name => imageInventory(name, true), name => docker(['image', 'rm', '--no-prune', name], cleanup));
    if (retained) report.retained_driver_tag = tag;
    report.cleanup = {
      containers_absent: pending.length === 0,
      driver_tag_disposition_verified: imagePending.length === 0,
      docker_cli_closed: report.commands.every(command => command.closed),
      daemon_mutations_confirmed: report.commands.every(command => !command.daemon_mutation_uncertain),
      config_removed: false,
    };
    if (pending.length) report.unconfirmed_containers = pending;
    if (imagePending.length) report.unconfirmed_driver_tag = tag;
    try {
      fs.rmdirSync(config);
      report.cleanup.config_removed = true;
    } catch (error) {
      report.failure ||= `docker-config-cleanup-${error.code}`;
    }
    if (maintenanceLock) {
      report.cleanup.maintenance_lock_released = await maintenanceLock.finish(Object.values(report.cleanup).every(Boolean));
      if (!report.cleanup.maintenance_lock_released) report.quarantined = prefix;
    }
    if (signalController.signal.aborted) report.failure ||= `interrupted-${signalController.signal.reason}`;
    for (const [index, signal] of signals.entries()) process.removeListener(signal, handlers[index]);
    report.completed_at = new Date().toISOString();
    const verified = !report.failure && Object.values(report.cleanup).every(Boolean);
    report.hardware_acceptance = Boolean(gpu && verified && report.gpu?.accepted && report.artifact?.frames === 30);
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = (gpu ? report.hardware_acceptance : verified) ? 0 : 1;
  }
}

if (require.main === module) {
  Promise.resolve().then(() => {
    assert.ok(process.argv.length <= 4, 'unexpected experiment arguments');
    return main(process.argv[2], process.argv[3]);
  }).catch(error => {
    process.stderr.write(String(error.message) + '\n');
    process.exitCode = 1;
  });
}

module.exports = { containerArgs, inspectBoundary, pinnedSource, maintenanceSnapshot, safeDockerMounts, relaySnapshotScript };

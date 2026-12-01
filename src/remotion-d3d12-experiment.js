'use strict';

// Fixed local experiment for the owned synthetic fixture and pinned image.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { runBounded, cleanupNamed, daemonMutationUncertain } = require('./remotion-d3d12-runtime');
const { acquireMaintenanceLock } = require('./remotion-d3d12-lock');
const { D3D12_QUEUE_EVIDENCE, D3D12_CAPACITY_TIMING, projectD3D12RendererCheck } = require('./remotion-probe-config');

const IMAGE = 'sha256:90103e6dcd76f1540bc29df037e66cf28bdff97e2bd6556446a405b5dcbd60c3';
const ADAPTER = 'NVIDIA GeForce RTX 3060';
const MAX_VIDEO = 512 * 1024;
const DRIVER_PINS = Object.freeze({
  '/usr/lib/wsl/lib/libd3d12.so': 'b3d78d409a4dbbe8612551fc0c0d746d3e58d7997ee7eba78ce1064d77cfa8c3',
  '/usr/lib/wsl/lib/libd3d12core.so': 'a4104a2022932d8e6c714f103ebd89db1c5bdbf36fe92151c88d3d93d4e3894d',
  '/usr/lib/wsl/lib/libdxcore.so': '83d1671a839bcf71709349e77cd68341515df2e63080765618876996a0f4190c',
  '/usr/lib/wsl/drivers/nv_dispi.inf_amd64_da865124972e1f80/libnvwgf2umx.so': '5b9bc430cd506c2c0e75e3168617dd5703825b0540db5b0b2f5b713683628b74',
});

const PROGRAM_FILES = 'C:\\Program Files';
const DOCKER = path.win32.join(PROGRAM_FILES, 'Docker', 'Docker', 'resources', 'bin', 'docker.exe');
const HOST = 'npipe:////./pipe/dockerDesktopLinuxEngine';
const DXG = '/dev/dxg';
const SOURCE = path.resolve(__dirname, '../sandbox/remotion-d3d12/probe.cjs');
const DETAIL_SOURCE = path.resolve(__dirname, '../sandbox/remotion-d3d12/egl-diagnostic-primitives.cjs');
const WORKER_SHA = '939d93639a91e89704c0ef813c01b250ba1c3103f298716ab66513f657c8ec94';
const DETAIL_SHA = 'd6f58a8dfc622a2df64a93e9265c6a494da8c1134025e284d156e45da77c7f3a';
const DRIVER_IMAGE = 'sha256:a466b32897ab54bdd3af50b0d962fdbbdfe5f0728ab8da096ed7dcf9b5ecfeb4';
const MESA25_DRIVER_IMAGE = 'sha256:f59aa065fbf60a931aa23d902c4270171cd34bd9a3436eb62173b12fef042465';
const SYSTEM = 'C:\\Windows\\System32';
const WSL = path.join(SYSTEM, 'wsl.exe');
const NVIDIA = path.join(SYSTEM, 'nvidia-smi.exe');
const POWERSHELL = path.join(SYSTEM, 'WindowsPowerShell/v1.0/powershell.exe');
const MAINTENANCE = '--confirm-relay-offline-and-gpu-maintenance';
const OWNER_LABEL = 'io.alorbach.relay.remotion-d3d12-owner';
const QUEUE_SCOPE = Symbol(D3D12_QUEUE_EVIDENCE.execution_scope);
const QUEUE_CPU_SHARES = 128;
const QUEUE_MIN_FREE_MIB = 4096;
const QUEUE_MAX_GPU_UTILIZATION = 25;
const hash = value => createHash('sha256').update(value).digest('hex');
const TMPFS = '/tmp:rw,nosuid,nodev,size=2g,mode=1777';
const IMAGE_ENV = ['PATH', 'NODE_VERSION', 'YARN_VERSION', 'HOME', 'XDG_CACHE_HOME', 'NVIDIA_DRIVER_CAPABILITIES'];
const baseEnv = ['NVIDIA_VISIBLE_DEVICES=void'];
const gpuEnv = ['EGL_PLATFORM=surfaceless', 'GALLIUM_DRIVER=d3d12', `MESA_D3D12_DEFAULT_ADAPTER_NAME=${ADAPTER}`,
  'LD_LIBRARY_PATH=/usr/lib/wsl/lib'];

function containerArgs(name, worker, gpu, interactive = false, image = IMAGE, { owner, queued = false, mesaSurfaceless = false } = {}) {
  const args = ['container', 'create', '--name', name, '--pull', 'never', '--no-healthcheck', '--runtime', 'runc', '--network', 'none',
    '--ipc', 'private', '--cgroupns', 'private', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true',
    '--cpus', '2', '--memory', '5g', '--memory-swap', '5g', '--pids-limit', '256', '--shm-size', '128m', '--log-driver', 'none',
    '--ulimit', 'core=0', '--ulimit', 'fsize=536870912:536870912', '--tmpfs', TMPFS];
  if (interactive) args.push('--interactive');
  if (owner) args.push('--label', `${OWNER_LABEL}=${owner}`);
  if (queued) args.push('--cpu-shares', String(QUEUE_CPU_SHARES));
  for (const entry of [...baseEnv, ...(gpu ? gpuEnv : [])]) args.push('--env', entry);
  if (gpu && mesaSurfaceless) args.push('--env', 'LIBGL_ALWAYS_SOFTWARE=1');
  if (gpu) args.push('--device', `${DXG}:${DXG}:rw`);
  return [...args, '--entrypoint', '/usr/local/bin/node', image, '-e', worker];
}

function inspectBoundary(inspection, name, worker, gpu, interactive, image = IMAGE, { staging = false, queued = false, mesaSurfaceless = false } = {}) {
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
  if (queued) assert.equal(host.CpuShares, QUEUE_CPU_SHARES);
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
  const allowedEnv = [...IMAGE_ENV, ...baseEnv.map(setting => setting.split('=')[0]), ...gpuEnv.map(setting => setting.split('=')[0]), 'LIBGL_ALWAYS_SOFTWARE'];
  const env = new Map(config.Env.map(entry => [entry.split('=')[0], entry]));
  assert.equal(env.size, config.Env.length);
  assert.ok([...env.keys()].every(key => allowedEnv.includes(key)));
  for (const setting of baseEnv) assert.equal(env.get(setting.split('=')[0]), setting);
  for (const setting of gpuEnv) assert.equal(env.get(setting.split('=')[0]), gpu ? setting : undefined);
  assert.equal(env.get('LIBGL_ALWAYS_SOFTWARE'), gpu && mesaSurfaceless ? 'LIBGL_ALWAYS_SOFTWARE=1' : undefined);

  assert.ok(!host.Mounts?.length && !inspection.Mounts.length);
  assert.deepEqual(host.Devices || [], gpu ? [{ PathOnHost: DXG, PathInContainer: DXG, CgroupPermissions: 'rw' }] : []);
  return { name, image: inspection.Image, runtime: host.Runtime, network: host.NetworkMode, user: config.User, read_only: host.ReadonlyRootfs,
    cap_drop: host.CapDrop, security_opt: host.SecurityOpt, privileged: host.Privileged, mounts: [], devices: host.Devices || [],
    ...(queued ? { cpu_shares: host.CpuShares } : {}),
    ...(staging ? { state: inspection.State.Status, started_at: inspection.State.StartedAt } : {}) };
}

function pinnedSource(source) {
  const normalized = source.replace(/\r\n/g, '\n');
  assert.equal(hash(normalized), WORKER_SHA, 'experiment worker does not match reviewed digest');
  return normalized;
}

function pinnedDetailSource(source) {
  const normalized = source.replace(/\r\n/g, '\n');
  assert.equal(hash(normalized), DETAIL_SHA, 'experiment diagnostic source does not match reviewed digest');
  return normalized;
}

// Created only while reading and verifying the two immutable source files,
// before any temporary directory, maintenance lock, CLI or container exists.
class PinnedSourcePreflightError extends Error {
  constructor() { super('D3D12 probe source is unavailable or unverified'); }
}

function readPinnedWorkerSources() {
  try {
    return { source: pinnedSource(fs.readFileSync(SOURCE, 'utf8')),
      detailSource: pinnedDetailSource(fs.readFileSync(DETAIL_SOURCE, 'utf8')) };
  } catch {
    throw new PinnedSourcePreflightError();
  }
}

async function stageDriverImage(create, docker, execute, inspect, staging, tag, boundary, createTar, owner) {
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
  const id = await create(containerArgs(staging, '', false, false, IMAGE, { owner }).filter(arg => arg !== '--read-only'));
  boundary.before_copy = inspectBoundary(await inspect(id), staging, '', false, false, IMAGE, { staging: true });
  const context = createTar(files);
  await docker(['container', 'cp', '-', `${id}:/`], { input: context, timeout: 45000 });
  boundary.after_copy = inspectBoundary(await inspect(id), staging, '', false, false, IMAGE, { staging: true });
  const commit = (await docker(['container', 'commit', '--no-pause', id, tag], { timeout: 60000 })).stdout;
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

function capacityError(reason) {
  const error = new Error(`NVIDIA GPU capacity check: ${reason}`);
  error.capacityReason = reason;
  return error;
}

async function queuedGpuSnapshot(execute, timeout) {
  const started = process.hrtime.bigint();
  const result = await execute(NVIDIA, ['--query-gpu=index,name,memory.total,memory.used,memory.free,utilization.gpu',
    '--format=csv,noheader,nounits'], { timeout, closeGrace: D3D12_CAPACITY_TIMING.closeGraceMs, stdoutLimit: 512 });
  const ageMs = Number(process.hrtime.bigint() - started) / 1e6;
  if (result.reason === 'timeout') throw capacityError('timeout');
  if (result.reason === 'output_limit') throw capacityError('parse');
  if (result.closed !== true) throw capacityError('unavailable');
  if (Number.isInteger(result.status) && result.status !== 0) throw capacityError('nonzero');
  if (!result.ok) throw capacityError('unavailable');
  if (ageMs > timeout) throw capacityError('stale');
  if (!Buffer.isBuffer(result.stdout)) throw capacityError('parse');
  const output = result.stdout.toString('utf8').trim();
  if (!output) throw capacityError('parse');
  const rows = output.split(/\r?\n/);
  if (rows.length !== 1) throw capacityError('adapter');
  const [index, adapter, ...values] = rows[0].split(',').map(value => value.trim());
  if (values.length !== 4 || !values.every(value => /^\d{1,8}$/.test(value))) throw capacityError('parse');
  if (index !== '0' || adapter !== ADAPTER) throw capacityError('adapter');
  const [totalMiB, usedMiB, freeMiB, utilization] = values.map(Number);
  // Reserved framebuffer memory can leave total above used + free.
  if (totalMiB <= 0 || usedMiB + freeMiB > totalMiB || utilization > 100) throw capacityError('parse');
  return {
    checked_at: new Date().toISOString(),
    total_mib: totalMiB,
    used_mib: usedMiB,
    free_mib: freeMiB,
    utilization_percent: utilization,
    sufficient: freeMiB >= QUEUE_MIN_FREE_MIB && utilization <= QUEUE_MAX_GPU_UTILIZATION,
  };
}

async function waitForQueuedGpuCapacity(execute, signal, diagnostics) {
  const { windowMs, queryMs, closeGraceMs, retryDelayMs, minRetryBudgetMs } = D3D12_CAPACITY_TIMING;
  const started = performance.now();
  const deadline = started + windowMs;
  let capacity;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0 || (capacity && remaining < minRetryBudgetMs)) break;
      diagnostics.samples++;
      capacity = await queuedGpuSnapshot(execute, Math.min(queryMs, remaining));
      if (capacity.sufficient) {
        if (performance.now() > deadline) throw capacityError('stale');
        diagnostics.reason = 'sufficient';
        return capacity;
      }
      if (deadline - performance.now() < retryDelayMs + minRetryBudgetMs) break;
      await delay(retryDelayMs, undefined, { signal });
    }
    if (!capacity) throw capacityError('timeout');
    diagnostics.reason = 'insufficient';
    return capacity;
  } catch (error) {
    diagnostics.reason = signal?.aborted ? 'cancelled' : error?.capacityReason || 'unavailable';
    throw error;
  } finally {
    diagnostics.elapsed_ms = Math.min(windowMs + closeGraceMs, Math.floor(performance.now() - started));
  }
}

async function runExperiment(mode, { signal, createTar, executeCommand = runBounded, takeLock = acquireMaintenanceLock, mesaSurfaceless = false, mesa25 = false } = {}, scope) {
  assert.equal(typeof mesaSurfaceless, 'boolean');
  assert.equal(typeof mesa25, 'boolean');
  assert.ok(!(mesaSurfaceless || mesa25) || (mode === '--hardware' && scope === QUEUE_SCOPE));
  const driverImage = mesa25 ? MESA25_DRIVER_IMAGE : DRIVER_IMAGE;
  assert.ok(['--cpu-only', '--driver-cpu-only', '--prepare-driver-image', '--hardware'].includes(mode));
  const gpu = mode === '--hardware';
  const queued = scope === QUEUE_SCOPE;
  const verifyDriver = gpu || mode === '--driver-cpu-only';
  const prepare = mode === '--prepare-driver-image';
  const { source, detailSource } = readPinnedWorkerSources();
  const prefix = `relay-remotion-d3d12-${randomUUID()}`;
  const config = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  let maintenanceLock, tag;
  let nvidiaCliClosed = true;
  const owned = new Map();
  const report = { started_at: new Date().toISOString(), mode, ...(mesaSurfaceless ? { mesa_surfaceless: true } : {}), ...(mesa25 ? { mesa25: true } : {}), ...(queued ? D3D12_QUEUE_EVIDENCE : {}), image_id: IMAGE, deployment_gate: 'closed',
    probe_source_sha256: hash(source), commands: [], boundaries: {}, hardware_acceptance: false };

  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: os.tmpdir(), TMP: os.tmpdir() };
  // NVIDIA-SMI needs ProgramFiles to initialize NVML with this Windows driver.
  const nvidiaEnv = { ...env, ProgramFiles: PROGRAM_FILES };
  const execute = async (executable, args, options) => {
    if (executable !== NVIDIA) return executeCommand(executable, args, { env, signal, ...options });
    const previousClosure = nvidiaCliClosed;
    nvidiaCliClosed = false;
    const result = await executeCommand(executable, args, { env: nvidiaEnv, signal, ...options });
    nvidiaCliClosed = previousClosure && result.closed === true;
    return result;
  };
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
    owned.set(name, null);
  }
  async function createContainer(name, args) {
    const { stdout } = await docker(args);
    assert.match(stdout, /^[a-f0-9]{64}$/);
    owned.set(name, stdout);
    return stdout;
  }
  async function removeOwnedContainer(name) {
    // A name collision or unknown create response cannot identify an owned
    // object. Check the unique label and remove only the inspected full ID.
    const result = await docker(['container', 'inspect', '--format', `{{.Id}} {{index .Config.Labels "${OWNER_LABEL}"}}`, name], cleanupOptions);
    const [id, label] = result.stdout.split(' ');
    if (result.ok && /^[a-f0-9]{64}$/.test(id) && label === prefix && (!owned.get(name) || owned.get(name) === id)) {
      await docker(['container', 'rm', '--force', id], cleanupOptions);
    }
  }
  const cleanupOptions = { required: false, clean: true };
  async function runWorker(role, expression, withDevice, input, timeout = 20000, image = IMAGE) {
    const name = `${prefix}-${role}`;
    await claimContainer(name);
    const worker = `const __relayEglDetails=(()=>{const module={exports:{}};${detailSource}\nreturn module.exports;})();\n${source}\nPromise.resolve().then(() => ${expression}).then(report => process.stdout.write(JSON.stringify(report) + '\\n')).catch(error => {process.stderr.write(String(error.message).slice(0, 1500) + '\\n'); process.exitCode = 1;});`;
    const interactive = Buffer.isBuffer(input);
    const id = await createContainer(name, containerArgs(name, worker, withDevice, interactive, image, { owner: prefix, queued, mesaSurfaceless }));
    const before = await inspect(id);
    assert.equal(before.Id, id);
    assert.equal(before.Config.Labels[OWNER_LABEL], prefix);
    report.boundaries[role] = inspectBoundary(before, name, worker, withDevice, interactive, image, { queued, mesaSurfaceless });
    if (withDevice) {
      try {
        if (queued) {
          report.capacity_check = { samples: 0 };
          report.gpu_capacity = await waitForQueuedGpuCapacity(execute, signal, report.capacity_check);
        } else report.maintenance = await maintenanceSnapshot(docker, execute);
      } catch (error) {
        report.failure_code = queued ? 'remotion_gpu_capacity_unverified' : 'remotion_gpu_coexistence_unverified';
        throw error;
      }
      if (queued && !report.gpu_capacity.sufficient) {
        report.failure_code = 'remotion_gpu_capacity_insufficient';
        throw new Error('Insufficient reported VRAM or high NVIDIA utilization');
      }
      assert.ok(maintenanceLock?.held, 'maintenance lock helper exited before worker start');
      report.renderer_check = { stage: 'docker_worker', outcome: 'error' };
    }
    const original = (await docker(['container', 'start', '--attach', ...(interactive ? ['--interactive'] : []), id], { input, timeout })).stdout;
    const inspectionAfter = await inspect(id);
    assert.equal(inspectionAfter.Id, id);
    assert.equal(inspectionAfter.State.Status, 'exited');
    assert.equal(inspectionAfter.State.ExitCode, 0);
    assert.equal(inspectionAfter.State.Running, false);
    assert.equal(inspectionAfter.State.OOMKilled, false);
    return JSON.parse(original.split(/\r?\n/).at(-1));
  }

  try {
    signal?.throwIfAborted();
    if (gpu || prepare) maintenanceLock = await takeLock(prefix);
    for (const image of verifyDriver ? [IMAGE, driverImage] : [IMAGE]) {
      const { ok, stdout } = await docker(['image', 'inspect', '--format', '{{.Id}}', image], { required: false, stdoutLimit: 256 });
      if (!ok || stdout !== image) {
        report.failure_code = 'remotion_operator_image_unverified';
        throw new Error('pinned-image-unavailable');
      }
    }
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
      const { image, context_sha256 } = await stageDriverImage(args => createContainer(staging, args), docker, execute, inspect, staging,
        tag, stagingBoundary, createTar, prefix);
      report.driver_image_id = image;
      report.context_sha256 = context_sha256;
      report.driver_image_pins = await runWorker('driver-cpu', 'workerBoundary(false, true)', false, undefined, 20000, image);
      assert.deepEqual(report.driver_image_pins, DRIVER_PINS);
    }

    if (verifyDriver) {
      report.driver_image_id = driverImage;
      report.driver_image_pins = await runWorker('driver-cpu', 'workerBoundary(false, true)', false, undefined, 20000, driverImage);
      assert.deepEqual(report.driver_image_pins, DRIVER_PINS);
    }

    if (gpu) {
      const { media, ...checks } = await runWorker('gpu', 'probe()', true, undefined, 180000, driverImage);
      report.gpu = checks;
      report.renderer_check = projectD3D12RendererCheck(checks.renderer_check);
      if (checks.accepted !== true) {
        report.failure_code = 'remotion_gpu_unavailable';
        throw new Error(checks.failure || 'hardware-webgl-required');
      }
      assert.equal(typeof media, 'string');
      const bytes = Buffer.from(media, 'base64');
      assert.ok(bytes.length >= 32 && bytes.length <= MAX_VIDEO && bytes.toString('base64') === media);
      report.artifact = await runWorker('verify', 'verifyVideo()', false, bytes, 40000);
      assert.equal(report.artifact.sha256, hash(bytes));
    }
  } catch (error) {
    report.failure = String(error.message).slice(0, 2000);
  } finally {
    const pending = await cleanupNamed(owned.keys(), name => inventory(name, true), removeOwnedContainer);
    const retained = prepare && tag && !report.failure && !signal?.aborted && !pending.length &&
      report.commands.every(command => command.closed && !command.daemon_mutation_uncertain);
    const imagePending = await cleanupNamed(tag && !retained ? [tag] : [], name => imageInventory(name, true), name => docker(['image', 'rm', '--no-prune', name], cleanupOptions));
    if (retained) report.retained_driver_tag = tag;
    report.cleanup = {
      containers_absent: pending.length === 0,
      driver_tag_disposition_verified: imagePending.length === 0,
      docker_cli_closed: report.commands.every(command => command.closed),
      nvidia_cli_closed: nvidiaCliClosed,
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
    if (signal?.aborted) report.failure ||= 'interrupted';
    report.completed_at = new Date().toISOString();
    const verified = !report.failure && Object.values(report.cleanup).every(Boolean);
    report.hardware_acceptance = Boolean(gpu && verified && report.gpu?.accepted && report.artifact?.frames === 30);
  }
  return report;
}

async function runQueuedD3D12Probe(image, session, { executeCommand, takeLock, mesaSurfaceless = false, mesa25 = false } = {}) {
  // The coordinator can be constructed with any JobManager. Only a listening
  // Bridge issues a claim, through its private callback from the server queue.
  const { claimServerD3D12QueueSession } = require('./server');
  if (!claimServerD3D12QueueSession(session) || process.platform !== 'win32') {
    return { success: false, code: 'remotion_operator_configuration_required', termination_confirmed: true };
  }
  if (image !== (mesa25 === true ? MESA25_DRIVER_IMAGE : DRIVER_IMAGE)) {
    return { success: false, code: 'remotion_operator_image_unverified', termination_confirmed: true };
  }
  let report;
  try {
    report = await runExperiment('--hardware', { signal: session.signal, executeCommand, takeLock, mesaSurfaceless, mesa25 }, QUEUE_SCOPE);
  } catch (error) {
    if (error instanceof PinnedSourcePreflightError) {
      return { ...D3D12_QUEUE_EVIDENCE, success: false,
        code: 'remotion_operator_configuration_required', termination_confirmed: true };
    }
    throw error;
  }
  return {
    ...D3D12_QUEUE_EVIDENCE,
    ...(report.mesa_surfaceless === true ? { mesa_surfaceless: true } : {}),
    ...(report.mesa25 === true ? { mesa25: true } : {}),
    capacity_check: report.capacity_check,
    renderer_check: report.renderer_check,
    success: report.hardware_acceptance,
    code: report.failure_code,
    termination_confirmed: Object.values(report.cleanup).every(Boolean),
  };
}

module.exports = { containerArgs, inspectBoundary, pinnedSource, pinnedDetailSource, maintenanceSnapshot, safeDockerMounts, relaySnapshotScript,
  runExperiment, runQueuedD3D12Probe, DRIVER_IMAGE, MESA25_DRIVER_IMAGE, MAINTENANCE };

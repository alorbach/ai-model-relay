'use strict';

const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Transform, Writable } = require('stream');
const { pipeline } = require('stream/promises');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const IMAGE = /^sha256:[a-f0-9]{64}$/;
const MAX_INPUT = 64 * 1024 ** 2;
const MAX_OUTPUT = 1024 ** 3;
const MAX_TRANSFER = 1024 ** 3 + 30000 * 2048 + 128;
const failed = (code, termination_confirmed = true) => ({ success: false, code, termination_confirmed });
function validateRemotionSettings(value, maxConcurrency = 2) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['upload_id', 'composition_id', 'props', 'codec', 'concurrency', 'width', 'height', 'fps', 'frames'].includes(key))) return null;
  const { upload_id, composition_id, props = {}, codec = 'h264', concurrency = 1, width = 1920, height = 1080, fps = 30, frames = 300 } = value;
  const integer = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
  if (typeof upload_id !== 'string' || !UUID.test(upload_id) || typeof composition_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(composition_id) || codec !== 'h264' || !integer(concurrency, 1, maxConcurrency) || !integer(width, 64, 3840) || width % 2 || !integer(height, 64, 3840) || height % 2 || width * height > 8294400 || !integer(fps, 1, 60) || !integer(frames, 1, 3600) || !props || typeof props !== 'object' || Array.isArray(props)) return null;
  let serialized;
  try {
    let count = 0;
    const visit = (item, depth) => {
      if (++count > 4096 || depth > 16) throw new Error('props-limit');
      if (item === null || ['string', 'boolean'].includes(typeof item)) return;
      if (typeof item === 'number' && Number.isFinite(item)) return;
      if (!item || typeof item !== 'object' || (!Array.isArray(item) && ![Object.prototype, null].includes(Object.getPrototypeOf(item)))) throw new Error('invalid-props');
      for (const key of Object.keys(item)) {
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        if (['__proto__', 'constructor', 'prototype'].includes(key) || !descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('invalid-props');
        visit(descriptor.value, depth + 1);
      }
    };
    visit(props, 0); serialized = JSON.stringify(props);
    if (Buffer.byteLength(serialized) > 16384) return null;
  } catch { return null; }
  return { upload_id, composition_id, props: JSON.parse(serialized), codec, concurrency, width, height, fps, frames };
}
function validateGpu(value) {
  return !!value && Object.keys(value).sort().join(',') === 'feature_status,readback,renderer,webgl,webgl2' && value.webgl === true && value.webgl2 === true && value.readback === true && value.feature_status === 'enabled' && typeof value.renderer === 'string' && value.renderer.length <= 512 && /ANGLE/i.test(value.renderer) && /NVIDIA/i.test(value.renderer) && !/swiftshader|llvmpipe|softpipe|software|lavapipe|microsoft basic/i.test(value.renderer);
}
function operatorContainerMatches(value, image) {
  const host = value?.HostConfig;
  const gpu = host?.DeviceRequests;
  const env = value?.Config?.Env;
  const expectedEnv = [
    'RELAY_REMOTION_MODE=probe', 'RELAY_REMOTION_SETTINGS={}', 'NVIDIA_DRIVER_CAPABILITIES=graphics,utility,compute',
    'HOME=/tmp/home', 'XDG_CACHE_HOME=/tmp/cache', 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  ];
  if (!Array.isArray(env) || !expectedEnv.every(item => env.includes(item)) ||
      env.some(item => !expectedEnv.includes(item) && !/^(NODE_VERSION|YARN_VERSION)=\d+\.\d+\.\d+$/.test(item)) ||
      new Set(env.map(item => item.split('=', 1)[0])).size !== env.length) return false;
  return value?.Image === image && value.Config?.User === '10001:10001' &&
    value.Path === '/usr/bin/python3' && JSON.stringify(value.Args) === '["/opt/relay/bootstrap.py"]' &&
    JSON.stringify(value.Config.Healthcheck?.Test) === '["NONE"]' &&
    host?.Runtime === 'runc' && host.NetworkMode === 'none' && host.PidMode === '' && host.IpcMode === 'private' &&
    host.CgroupnsMode === 'private' && !host.Init && host.Privileged === false && host.ReadonlyRootfs === true &&
    JSON.stringify(host.CapDrop) === '["ALL"]' && !host.CapAdd?.length &&
    JSON.stringify(host.SecurityOpt) === '["no-new-privileges=true"]' &&
    !value.Mounts?.length && !host.Binds?.length && !host.Mounts?.length && !host.VolumesFrom?.length &&
    !host.Devices?.length && !host.DeviceCgroupRules?.length && !Object.keys(host.PortBindings || {}).length &&
    host.Memory === 5 * 1024 ** 3 && host.MemorySwap === host.Memory && host.PidsLimit === 256 && host.NanoCpus === 2000000000 &&
    host.Tmpfs?.['/tmp'] === 'rw,nosuid,nodev,size=4g,mode=1777' && Object.keys(host.Tmpfs).length === 1 &&
    host.LogConfig?.Type === 'none' && Object.keys(value.NetworkSettings?.Networks || {}).join(',') === 'none' &&
    gpu?.length === 1 && gpu[0].Driver === '' && JSON.stringify(gpu[0].DeviceIDs) === '["0"]' && gpu[0].Count === 0 &&
    JSON.stringify(gpu[0].Capabilities) === '[["gpu"]]' && !Object.keys(gpu[0].Options || {}).length;
}
function createRemotionSandbox(options = {}) {
  const executable = options.dockerExecutable || '';
  const image = options.imageId || '';
  const platform = options.platform || process.platform;
  const spawnProcess = options.spawn || spawn;
  const timeout = options.timeoutMs ?? 1800000;
  const stopGraceMs = options.stopGraceMs ?? 1000;
  const streamDrainMs = options.streamDrainMs ?? 1000;
  const maxConcurrency = options.maxConcurrency ?? 2;
  const configured = options.enabled === true && path.isAbsolute(executable) && IMAGE.test(image) && ['linux', 'win32'].includes(platform) && Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 86400000 && Number.isInteger(maxConcurrency) && maxConcurrency >= 1 && maxConcurrency <= 4 && [stopGraceMs, streamDrainMs].every(value => Number.isSafeInteger(value) && value > 0 && value <= 5000);
  let occupied = false, quarantined = false, probe = null;

  function cli(args, { signal, input, inputLimit = MAX_INPUT, output, limit = 65536, duration = 10000, strictMutation = false } = {}) {
    return new Promise(resolve => {
      let child, timer, stopTimer, drainTimer, sink, inputBound, outputBound;
      let closed = false, exitCode = -1, done = false, stopping = false, watching = false, transfersSettled = false, reason = '', bytes = 0, stderrBytes = 0;
      const buffers = []; let inputTransfer = Promise.resolve(), outputTransfer = Promise.resolve();
      const settle = (code, confirmed) => {
        if (done) return; done = true;
        clearTimeout(timer); clearTimeout(stopTimer); clearTimeout(drainTimer);
        signal?.removeEventListener('abort', abort); output?.removeListener('error', outputError);
        if (!confirmed) quarantined = true;
        resolve({ ok: code === 0 && !reason && confirmed, reason, stdout: Buffer.concat(buffers), bytes, termination_confirmed: confirmed });
      };
      const watchTransfers = () => {
        if (watching) return; watching = true;
        Promise.allSettled([inputTransfer, outputTransfer]).then(transfers => {
          transfersSettled = true;
          if (transfers.some(item => item.status === 'rejected')) reason ||= 'stream_error';
          if (closed || !child) settle(exitCode, true);
        });
      };
      const stop = why => {
        if (done) return; reason ||= why;
        if (stopping) return; stopping = true;
        // A killed Docker client may have left a request running in the daemon.
        if (strictMutation) quarantined = true;
        // kill() is a request, not exit evidence. Keep a bounded close/stream
        // barrier; the caller separately confirms complete container removal.
        stopTimer = setTimeout(() => settle(-1, (!child || closed) && transfersSettled), stopGraceMs);
        try { child?.kill('SIGKILL'); } catch {}
        child?.stdout?.destroy(); child?.stdin?.destroy(); input?.destroy?.();
        inputBound?.destroy(); outputBound?.destroy(); sink?.destroy(); output?.destroy?.();
        watchTransfers();
        if ((!child || closed) && transfersSettled) settle(-1, true);
      };
      const finish = (code, signal) => {
        closed = true; exitCode = code;
        if (strictMutation && (signal || code === null)) quarantined = true;
        if (done) return;
        watchTransfers();
        if (transfersSettled) return settle(code, true);
        // Process exit cannot clear the whole deadline while a caller Writable
        // holds its write callback forever. Abort and quarantine that lane.
        drainTimer = setTimeout(() => { quarantined = true; stop('stream_timeout'); }, streamDrainMs);
      };
      const abort = () => stop('cancelled');
      const outputError = () => stop('stream_error');
      try {
        child = spawnProcess(executable, ['--host', platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock', ...args], {
          shell: false, windowsHide: true,
          env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', ...(platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) },
          stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        });
        child.once('error', () => stop('cli_error'));
        child.once('close', finish);
        child.stderr.on('data', part => { stderrBytes += part.length; if (stderrBytes > 1024 ** 2) stop('log_limit'); });
        if (input) {
          inputBound = new Transform({ transform(part, encoding, next) { this.total = (this.total || 0) + part.length; next(this.total > inputLimit ? new Error('input_limit') : null, part); } });
          inputTransfer = pipeline(input, inputBound, child.stdin);
          inputTransfer.catch(() => stop('input_error'));
        }
        if (output) {
          outputBound = new Transform({ transform(part, encoding, next) { bytes += part.length; next(bytes > limit ? new Error('output_limit') : null, part); } });
          sink = new Writable({ write(part, encoding, next) { output.write(part, next); } });
          output.once('error', outputError);
          outputTransfer = pipeline(child.stdout, outputBound, sink);
          outputTransfer.catch(() => stop(bytes > limit ? 'output_limit' : 'stream_error'));
        } else child.stdout.on('data', part => { bytes += part.length; if (bytes > limit) stop('output_limit'); else buffers.push(Buffer.from(part)); });
        if (!done) {
          timer = setTimeout(() => stop('timeout'), duration);
          signal?.addEventListener('abort', abort, { once: true });
          if (signal?.aborted) abort();
        }
      } catch { stop('cli_error'); }
    });
  }
  async function remove(name, strict = false) {
    const removed = await cli(['container', 'rm', '--force', name], { strictMutation: strict });
    if (!strict && removed.ok && removed.stdout.toString().trim() === name) return true;
    const inventory = await cli(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}']);
    return inventory.ok && inventory.stdout.toString().trim() === '';
  }
  async function execute(mode, settings, session, input, output) {
    const strict = mode === 'operator-probe';
    const probing = strict || mode === 'probe';
    const workerMode = probing ? 'probe' : mode;
    const name = `relay-remotion-${crypto.randomUUID()}`;
    let result = failed('remotion_sandbox_failed');
    try {
      const strictOptions = strict ? ['--no-healthcheck', '--runtime', 'runc', '--ipc', 'private', '--cgroupns', 'private', '--init=false'] : [];
      const args = ['container', 'create', '--interactive', '--name', name, '--pull', 'never', ...strictOptions, '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--gpus', 'device=0', '--cpus', '2', '--cpu-shares', '128', '--memory', '5g', '--memory-swap', '5g', '--pids-limit', '256', '--shm-size', '128m', '--ulimit', 'core=0', '--ulimit', 'fsize=1073741824:1073741824', '--log-driver', 'none', '--tmpfs', '/tmp:rw,nosuid,nodev,size=4g,mode=1777', '--env', `RELAY_REMOTION_MODE=${workerMode}`, '--env', `RELAY_REMOTION_SETTINGS=${JSON.stringify(settings || {})}`, '--entrypoint', '/usr/bin/python3', image, '/opt/relay/bootstrap.py'];
      const created = await cli(args, { strictMutation: strict, signal: strict ? session.signal : undefined });
      if (!created.ok || !/^[a-f0-9]{64}\s*$/.test(created.stdout.toString())) throw new Error('create-failed');
      if (strict && !session.signal?.aborted) {
        const topology = await cli(['container', 'inspect', name], { signal: session.signal });
        if (!topology.ok || !operatorContainerMatches(JSON.parse(topology.stdout.toString())[0], image)) throw new Error('operator-container-unverified');
      }
      if (strict && session.signal?.aborted) { result = failed('remotion_cancelled'); throw new Error('cancelled-before-start'); }
      const started = await cli(['container', 'start', '--attach', '--interactive', name], { signal: session.signal, input, inputLimit: mode === 'installed' ? MAX_TRANSFER : MAX_INPUT, output, limit: probing ? 2048 : MAX_OUTPUT, duration: probing ? Math.min(timeout, 60000) : timeout, strictMutation: strict });
      if (!started.ok) { result = failed(`remotion_${['cancelled', 'timeout', 'output_limit', 'input_error'].includes(started.reason) ? started.reason : 'sandbox_failed'}`); throw new Error('start-failed'); }
      const inspected = await cli(['container', 'inspect', '--format', '{{json .State}}', name]);
      let state; try { state = JSON.parse(inspected.stdout.toString()); } catch {}
      if (!inspected.ok || state?.Running !== false || state.Status !== 'exited' || state.ExitCode !== 0 || state.OOMKilled !== false) throw new Error('exit-failed');
      if (probing) {
        let gpu; try { gpu = JSON.parse(started.stdout.toString()); } catch {}
        result = validateGpu(gpu) ? { success: true, termination_confirmed: true, gpu } : failed('remotion_gpu_unavailable');
      } else result = started.bytes >= 32 ? { success: true, termination_confirmed: true, mime_type: 'video/mp4', size_bytes: started.bytes } : failed('remotion_output_invalid');
    } catch { /* No Docker or untrusted project logs enter responses. */ }
    finally { input?.destroy?.(); const removed = await remove(name, strict); if (!removed || quarantined) { quarantined = true; result = failed('remotion_termination_unconfirmed', false); } }
    return result;
  }
  const api = {
    availability() {
      return { configured, operational: false, registry_installation: 'unavailable', gpu_webgl: probe ? 'validated' : 'unvalidated', gpu_probe: probe ? { checked_at: probe.checked_at, renderer: probe.gpu.renderer } : null,
        gl: 'angle-egl', software_fallback: false, explicit_host_mounts: false, user_configured_volumes: false, nvidia_runtime_driver_injection: true, gpu_memory_isolated: false, quarantined, max_concurrency: maxConcurrency };
    },
    async probeGpu(session = {}) {
      if (!configured || quarantined) return failed('remotion_operator_configuration_required', !quarantined);
      if (occupied) return failed('remotion_busy');
      if (session.signal?.aborted) return failed('remotion_cancelled');
      occupied = true; probe = null;
      try {
        const result = await execute('probe', null, session);
        if (result.success) probe = { checked_at: Date.now(), gpu: result.gpu };
        return result;
      } finally { occupied = false; }
    },
    async probeGpuForOperator(expectedImage, session = {}) {
      if (!configured || expectedImage !== image || quarantined) return failed('remotion_operator_configuration_required', !quarantined);
      if (occupied) return failed('remotion_busy');
      if (session.signal?.aborted) return failed('remotion_cancelled');
      occupied = true;
      try {
        const inspected = await cli(['image', 'inspect', '--format', '{{.Id}}', image], { signal: session.signal, limit: 256 });
        if (!inspected.ok || inspected.stdout.toString().trim() !== image) {
          return failed(session.signal?.aborted ? 'remotion_cancelled' : 'remotion_operator_image_unverified', !quarantined);
        }
        if (session.signal?.aborted) return failed('remotion_cancelled');
        const result = await execute('operator-probe', null, session);
        return { success: result.success, code: result.code, termination_confirmed: result.termination_confirmed };
      } finally { occupied = false; }
    },
    async runStream(payload, session, input) {
      input?.destroy?.();
      if (!validateRemotionSettings(payload, maxConcurrency)) return failed('remotion_payload_invalid');
      // The requested registry-restricted npm ci phase is not implemented.
      // A successful GPU probe must never accidentally enable HTTP rendering.
      return failed('remotion_registry_installation_unavailable', !quarantined);
    },
    // Explicit development-only harness for the immutable offline cache image.
    // Never expose this method through HTTP or advertise it as operational.
    async runOfflineDevelopmentStream(payload, session = {}, input, output) {
      const settings = validateRemotionSettings(payload, maxConcurrency);
      if (!settings) { input?.destroy?.(); return failed('remotion_payload_invalid'); }
      if (!configured || quarantined) { input?.destroy?.(); return failed('remotion_operator_configuration_required', !quarantined); }
      if (occupied) { input?.destroy?.(); return failed('remotion_busy'); }
      if (session.signal?.aborted) { input?.destroy?.(); return failed('remotion_cancelled'); }
      if (!input?.[Symbol.asyncIterator] || !output?.write || !output?.destroy) { input?.destroy?.(); return failed('remotion_stream_invalid'); }
      occupied = true;
      try { return await execute('render', settings, session, input, output); }
      finally { occupied = false; }
    },
    async runInstalledDevelopmentStream(payload, session = {}, input, output) {
      const settings = validateRemotionSettings(payload, maxConcurrency);
      if (!settings) { input?.destroy?.(); return failed('remotion_payload_invalid'); }
      if (!configured || quarantined) { input?.destroy?.(); return failed('remotion_operator_configuration_required', !quarantined); }
      if (occupied || session.signal?.aborted) { input?.destroy?.(); return failed(occupied ? 'remotion_busy' : 'remotion_cancelled'); }
      if (!input?.[Symbol.asyncIterator] || !output?.write || !output?.destroy) { input?.destroy?.(); return failed('remotion_stream_invalid'); }
      occupied = true;
      try { return await execute('installed', settings, session, input, output); }
      finally { occupied = false; }
    },
  };
  return api;
}
module.exports = { createRemotionSandbox, validateRemotionSettings, validateGpu, MAX_OUTPUT };

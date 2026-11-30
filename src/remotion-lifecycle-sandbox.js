'use strict';

// Development-only lifecycle lane. No caller can enable a public script phase.
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Transform, Writable } = require('stream');
const { pipeline } = require('stream/promises');
const { CONTRACT, MAX_WIRE, invocation } = require('../sandbox/remotion-lifecycle/lifecycle.cjs');
const IMAGE = /^sha256:[a-f0-9]{64}$/;
const TMPFS = 'rw,nosuid,nodev,size=3g,mode=1777';
const BOOTSTRAP = '/opt/relay/lifecycle/bootstrap.py';
const CONTAINER_ENV = {
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  HOME: '/tmp/home',
  XDG_CACHE_HOME: '/tmp/cache',
  NVIDIA_VISIBLE_DEVICES: 'void',
};
const failed = (code, termination_confirmed = true) => ({ success: false, code, termination_confirmed });
function validateLifecycleSettings(value) {
  try { invocation(value); return { contract: value.contract, input_sha256: value.input_sha256, input_size_bytes: value.input_size_bytes }; }
  catch { return null; }
}

function privateConfiguration(value, image, settings) {
  const host = value?.HostConfig;
  const config = value?.Config;
  const expectedEnv = new Map(Object.entries({ ...CONTAINER_ENV, RELAY_LIFECYCLE_SETTINGS: JSON.stringify(settings) }));
  if (!Array.isArray(config?.Env)) return false;
  for (const entry of config.Env) {
    const separator = entry.indexOf('=');
    if (separator < 1) return false;
    const key = entry.slice(0, separator), field = entry.slice(separator + 1);
    if (expectedEnv.get(key) === field) expectedEnv.delete(key);
    else if (!['NODE_VERSION', 'YARN_VERSION'].includes(key) || !/^\d+\.\d+\.\d+$/.test(field)) return false;
  }
  return !expectedEnv.size && new Set(config.Env.map(entry => entry.split('=', 1)[0])).size === config.Env.length &&
    value.Image === image && config.User === '10001:10001' && config.OpenStdin === true && config.Tty === false &&
    value.Path === '/usr/bin/python3' && JSON.stringify(value.Args) === JSON.stringify([BOOTSTRAP]) &&
    host?.Runtime === 'runc' && host.NetworkMode === 'none' && host.PidMode === '' && host.IpcMode === 'private' &&
    host.UTSMode === '' && host.CgroupnsMode === 'private' && !host.Init &&
    host.ReadonlyRootfs === true && host.Privileged === false && JSON.stringify(host.CapDrop) === '["ALL"]' &&
    !host.CapAdd?.length && JSON.stringify(host.SecurityOpt) === '["no-new-privileges=true"]' &&
    !host.Binds?.length && !host.Mounts?.length && !host.VolumesFrom?.length && !value.Mounts?.length &&
    !host.Devices?.length && !host.DeviceRequests?.length && !host.DeviceCgroupRules?.length &&
    !host.ExtraHosts?.length && !host.Dns?.length && !Object.keys(host.PortBindings || {}).length &&
    host.Memory === 4 * 1024 ** 3 && host.MemorySwap === 4 * 1024 ** 3 && host.PidsLimit === 128 && host.NanoCpus === 2000000000 &&
    host.Tmpfs?.['/tmp'] === TMPFS && Object.keys(host.Tmpfs).length === 1 && host.LogConfig?.Type === 'none' &&
    Object.keys(value.NetworkSettings?.Networks || {}).join(',') === 'none';
}

function createRemotionLifecycleSandbox(options = {}) {
  const executable = options.dockerExecutable || '', image = options.imageId || '';
  const platform = options.platform || process.platform, spawnProcess = options.spawn || spawn;
  const timeout = options.timeoutMs ?? 600000, grace = options.stopGraceMs ?? 1000;
  const configured = options.developmentEnabled === true && ['linux', 'win32'].includes(platform) &&
    path.isAbsolute(executable) && IMAGE.test(image) && Number.isSafeInteger(timeout) && timeout >= 1 && timeout <= 600000 &&
    Number.isSafeInteger(grace) && grace >= 1 && grace <= 5000;
  let occupied = false, quarantined = false;
  function cli(args, { input, output, managed = false, onFailure, signal, duration = 10000, inputLimit = MAX_WIRE, limit = 65536 } = {}) {
    let terminate;
    const promise = new Promise(resolve => {
      let child, timer, barrier, done = false, closed = false, forcing = false, watching = false, settled = false, exit = -1, reason = '', bytes = 0, received = 0, logBytes = 0;
      const parts = [], transfers = [];
      const mutation = !['inspect', 'ls'].includes(args[1]);
      const finish = confirmed => {
        if (done) return; done = true; clearTimeout(timer); clearTimeout(barrier); signal?.removeEventListener('abort', abort);
        if (!confirmed) quarantined = true;
        resolve({ ok: confirmed && !reason && exit === 0, stdout: Buffer.concat(parts), bytes, received, reason });
      };
      const watch = () => {
        if (watching) return; watching = true;
        Promise.allSettled(transfers).then(results => { settled = true; if (results.some(item => item.status === 'rejected')) reason ||= 'stream_error'; if (closed) finish(true); });
      };
      const force = why => {
        if (done || forcing) return; forcing = true; reason ||= why;
        if (mutation) quarantined = true;
        clearTimeout(barrier); barrier = setTimeout(() => finish(closed && settled), grace);
        try { child?.kill('SIGKILL'); } catch {}
        child?.stdin?.destroy(); child?.stdout?.destroy(); input?.destroy?.(); output?.destroy?.(); watch();
      };
      terminate = () => force('cli_close_unconfirmed');
      const stop = why => { if (done) return; reason ||= why; if (managed) onFailure?.(why); else force(why); };
      const abort = () => stop('cancelled');
      try {
        child = spawnProcess(executable, ['--host', platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock', ...args], {
          shell: false, windowsHide: true, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', ...(platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) },
          stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        });
        child.once('error', () => stop('cli_error'));
        child.once('close', (code, signal) => {
          if (signal || code === null) { reason ||= 'cli_signal_exit'; if (mutation) quarantined = true; }
          closed = true; exit = code; watch();
          if (settled) finish(true);
          else if (!barrier) barrier = setTimeout(() => { barrier = null; quarantined = true; stop('stream_timeout'); }, grace);
        });
        child.stderr.on('data', chunk => { logBytes += chunk.length; if (logBytes > 65536) stop('log_limit'); });
        if (input) transfers.push(pipeline(input, new Transform({ transform(chunk, encoding, next) { received += chunk.length; next(received > inputLimit ? new Error('input_limit') : null, chunk); } }), child.stdin));
        if (output) {
          const bound = new Transform({ transform(chunk, encoding, next) { bytes += chunk.length; next(bytes > limit ? new Error('output_limit') : null, chunk); } });
          const sink = new Writable({ write(chunk, encoding, next) { output.write(chunk, next); } });
          const outputError = () => stop('stream_error'); output.once('error', outputError);
          transfers.push(pipeline(child.stdout, bound, sink).finally(() => output.removeListener('error', outputError)));
        } else child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > limit) stop('output_limit'); else parts.push(Buffer.from(chunk)); });
        for (const transfer of transfers) transfer.catch(() => stop('stream_error'));
        timer = setTimeout(() => stop('timeout'), duration);
        signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
      } catch { closed = true; force('cli_error'); }
    });
    promise.forceTerminate = () => terminate?.();
    return promise;
  }
  async function remove(name) {
    await cli(['container', 'rm', '--force', name]);
    const inventory = await cli(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}']);
    return inventory.ok && inventory.stdout.toString().trim() === '';
  }
  async function checkConfiguration(name, settings) {
    const found = await cli(['container', 'inspect', name]);
    let value; try { value = JSON.parse(found.stdout.toString())[0]; } catch { return false; }
    return found.ok && privateConfiguration(value, image, settings);
  }
  return {
    availability() { return { operational: false, configured, contract: CONTRACT, lifecycle_scripts: 'development_only', isolation_validated: false,
      npm_compatibility: 'restricted_unvalidated', gpu: false, registry_socket: false, explicit_host_mounts: false, quarantined, occupied }; },
    async runStream(settings, session, input) { input?.destroy?.(); return failed('remotion_lifecycle_acceptance_required', !quarantined); },
    async runDevelopmentStream(payload, session = {}, input, output) {
      const settings = validateLifecycleSettings(payload);
      if (!settings) { input?.destroy?.(); return failed('remotion_lifecycle_payload_invalid'); }
      if (!configured || quarantined) { input?.destroy?.(); return failed('remotion_lifecycle_configuration_required', !quarantined); }
      if (occupied || session.signal?.aborted) { input?.destroy?.(); return failed(occupied ? 'remotion_busy' : 'remotion_cancelled'); }
      if (!input?.[Symbol.asyncIterator] || !output?.write || !output?.destroy) { input?.destroy?.(); return failed('remotion_lifecycle_stream_invalid'); }
      occupied = true;
      const name = 'relay-remotion-lifecycle-' + crypto.randomUUID(), controller = new AbortController();
      const cancel = () => controller.abort('cancelled');
      session.signal?.addEventListener('abort', cancel, { once: true });
      if (session.signal?.aborted) cancel();
      const timer = setTimeout(() => controller.abort('timeout'), timeout);
      const interrupted = new Promise(resolve => { if (controller.signal.aborted) resolve(); else controller.signal.addEventListener('abort', resolve, { once: true }); });
      let attached, result = failed('remotion_lifecycle_failed');
      try {
        const created = await cli(['container', 'create', '--interactive', '--name', name, '--pull', 'never', '--runtime', 'runc', '--network', 'none',
          '--ipc', 'private', '--cgroupns', 'private', '--init=false', '--read-only', '--user', '10001:10001',
          '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true',
          '--cpus', '2', '--memory', '4g', '--memory-swap', '4g', '--pids-limit', '128', '--ulimit', 'core=0', '--ulimit', 'fsize=1140850816:1140850816',
          '--log-driver', 'none', '--tmpfs', `/tmp:${TMPFS}`, ...Object.entries(CONTAINER_ENV).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
          '--env', `RELAY_LIFECYCLE_SETTINGS=${JSON.stringify(settings)}`, '--entrypoint', '/usr/bin/python3', image, BOOTSTRAP], { signal: controller.signal });
        if (!created.ok || !/^[a-f0-9]{64}\s*$/.test(created.stdout.toString()) || !await checkConfiguration(name, settings)) throw new Error('configuration-unconfirmed');
        if (controller.signal.aborted) throw new Error('cancelled');
        attached = cli(['container', 'start', '--attach', '--interactive', name], { input, output, inputLimit: settings.input_size_bytes, limit: MAX_WIRE,
          managed: true, onFailure: why => controller.abort(why), duration: timeout + 30000 });
        const execution = await Promise.race([attached, interrupted.then(() => null)]);
        if (!execution?.ok || execution.received !== settings.input_size_bytes || execution.bytes < 32) throw new Error('execution-failed');
        const inspected = await cli(['container', 'inspect', '--format', '{{json .State}}', name]);
        let state; try { state = JSON.parse(inspected.stdout.toString()); } catch {}
        if (inspected.ok && state?.Running === false && state.Status === 'exited' && state.ExitCode === 0 && state.OOMKilled === false) result = {
          success: true, termination_confirmed: true, size_bytes: execution.bytes, development_only: true, output_trusted: false, publication_approved: false,
        };
      } catch { /* No source, package contents, shell output or npm logs reach errors. */ }
      finally {
        clearTimeout(timer); session.signal?.removeEventListener('abort', cancel);
        if (!await remove(name)) quarantined = true;
        input.destroy?.();
        if (attached) {
          let barrier;
          const ended = await Promise.race([attached.then(() => true), new Promise(resolve => { barrier = setTimeout(() => resolve(false), grace); })]);
          clearTimeout(barrier);
          if (!ended) { quarantined = true; attached.forceTerminate(); }
          await attached;
        }
        occupied = false;
        if (quarantined) result = failed('remotion_lifecycle_termination_unconfirmed', false);
        else if (controller.signal.aborted) result = failed(controller.signal.reason === 'cancelled' ? 'remotion_cancelled' : controller.signal.reason === 'timeout' ? 'remotion_lifecycle_timeout' : 'remotion_lifecycle_failed');
      }
      return result;
    },
  };
}
module.exports = { createRemotionLifecycleSandbox, validateLifecycleSettings, privateConfiguration };

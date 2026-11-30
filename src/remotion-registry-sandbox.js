'use strict';

// Experimental installer lane only. No HTTP caller or availability gate may
// infer deployment isolation from these argument/inspect checks.
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable, Transform, Writable } = require('stream');
const { pipeline } = require('stream/promises');
const { registryPath, ORIGIN } = require('../sandbox/remotion-registry/lock.cjs');
const IMAGE = /^sha256:[a-f0-9]{64}$/;
const MAX_INPUT = 64 * 1024 ** 2;
const MAX_TRANSFER = 1024 ** 3 + 30000 * 2048 + 128;

function createRegistryInstallerSandbox(options = {}) {
  const platform = options.platform || process.platform;
  const executable = options.dockerExecutable || '';
  const spawnProcess = options.spawn || spawn;
  const timeout = options.timeoutMs ?? 600000;
  const grace = options.stopGraceMs ?? 1000;
  const socketTransport = options.transport === 'unix';
  const configured = options.developmentEnabled === true && path.isAbsolute(executable) &&
    IMAGE.test(options.installerImageId || '') && IMAGE.test(options.gatewayImageId || '') &&
    ['linux', 'win32'].includes(platform) && Number.isSafeInteger(timeout) && timeout >= 1 && timeout <= 600000 &&
    Number.isSafeInteger(grace) && grace >= 1 && grace <= 5000 &&
    (options.transport === undefined || ['tcp', 'unix'].includes(options.transport));
  let occupied = false, quarantined = false;

  function cli(args, { signal, input, inputLimit = MAX_INPUT, output, limit = 65536, duration = 10000, managedAttach = false, onFailure } = {}) {
    let forceTerminate;
    const promise = new Promise(resolve => {
      let child, timer, barrier, closed = false, done = false, forcing = false, reason = '', exit = -1;
      let bytes = 0, errors = 0, settled = false, watching = false;
      const chunks = [], transfers = [];
      const finish = confirmed => {
        if (done) return; done = true;
        clearTimeout(timer); clearTimeout(barrier); signal?.removeEventListener('abort', abort);
        if (!confirmed) quarantined = true;
        resolve({ ok: confirmed && exit === 0 && !reason, reason, bytes, stdout: Buffer.concat(chunks) });
      };
      const watch = () => {
        if (watching) return; watching = true;
        Promise.allSettled(transfers).then(results => {
          settled = true;
          if (results.some(item => item.status === 'rejected')) reason ||= 'stream_error';
          if (closed) finish(true);
        });
      };
      const forceStop = why => {
        if (done || forcing) return;
        forcing = true;
        reason ||= why;
        // A killed client cannot establish the outcome of an already-issued
        // daemon mutation, even if close and a later empty inventory follow.
        if (!['inspect', 'ls'].includes(args[1]) && args[0] !== 'version') quarantined = true;
        // Replace any process-close stream-drain timer. That timer merely
        // notifies the supervisor for managed attaches; it cannot serve as
        // this last-resort process/stream completion deadline.
        clearTimeout(barrier);
        barrier = setTimeout(() => finish(closed && settled), grace);
        try { child?.kill('SIGKILL'); } catch {}
        child?.stdin?.destroy(); child?.stdout?.destroy();
        input?.destroy?.(); output?.destroy?.();
        watch();
      };
      forceTerminate = () => forceStop('attach_close_unconfirmed');
      const stop = why => {
        if (done) return;
        reason ||= why;
        if (managedAttach) {
          // Wake the supervisor. It removes the daemon-side container before
          // asking this CLI to close; only a bounded fallback may kill it.
          onFailure?.(why);
        } else forceStop(why);
      };
      const abort = () => stop('cancelled');
      try {
        child = spawnProcess(executable, ['--host', platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock', ...args], {
          shell: false, windowsHide: true,
          env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', ...(platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) },
          stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        });
        child.once('error', () => stop('cli_error'));
        child.once('close', (code, signal) => {
          if (signal || code === null) {
            reason ||= 'cli_signal_exit';
            if (!['inspect', 'ls'].includes(args[1]) && args[0] !== 'version') quarantined = true;
          }
          closed = true; exit = code; watch();
          if (settled) finish(true);
          else if (!barrier) barrier = setTimeout(() => { barrier = null; quarantined = true; stop('stream_timeout'); }, grace);
        });
        child.stderr.on('data', chunk => { errors += chunk.length; if (errors > 65536) stop('log_limit'); });
        if (input) {
          let received = 0;
          transfers.push(pipeline(input, new Transform({ transform(chunk, encoding, next) {
            received += chunk.length; next(received > inputLimit ? new Error('input-limit') : null, chunk);
          } }), child.stdin));
        }
        if (output) {
          const bound = new Transform({ transform(chunk, encoding, next) {
            bytes += chunk.length; next(bytes > limit ? new Error('output-limit') : null, chunk);
          } });
          // Do not end the caller's artifact stream before container cleanup.
          const sink = new Writable({ write(chunk, encoding, next) { output.write(chunk, next); } });
          const onError = () => stop('stream_error');
          output.once('error', onError);
          const transfer = pipeline(child.stdout, bound, sink).finally(() => output.removeListener('error', onError));
          transfers.push(transfer);
        } else child.stdout.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > limit) stop('output_limit'); else chunks.push(Buffer.from(chunk));
        });
        for (const transfer of transfers) transfer.catch(() => stop('stream_error'));
        timer = setTimeout(() => stop('timeout'), duration);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      } catch { closed = true; forceStop('cli_error'); }
    });
    promise.forceTerminate = () => forceTerminate?.();
    return promise;
  }

  async function remove(kind, name) {
    await cli([kind, 'rm', ...(kind === 'container' ? ['--force'] : []), name]);
    const inventory = await cli([kind, 'ls', ...(kind === 'container' ? ['--all'] : []), '--format', kind === 'container' ? '{{.Names}}' : '{{.Name}}']);
    return inventory.ok && !inventory.stdout.toString().trim().split(/\r?\n/).includes(name);
  }
  function common(name, network, address) {
    return ['container', 'create', '--interactive', '--name', name, '--pull', 'never', '--network', network,
      ...(address ? ['--ip', address] : []), '--runtime', 'runc', '--env', 'NVIDIA_VISIBLE_DEVICES=void', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true',
      '--cpus', '2', '--memory', '2g', '--memory-swap', '2g', '--pids-limit', '128',
      '--ulimit', 'core=0', '--ulimit', 'fsize=1073741824:1073741824', '--log-driver', 'none',
      '--tmpfs', '/tmp:rw,nosuid,nodev,size=2g,mode=1777', '--dns', '127.0.0.1',
      '--sysctl', 'net.ipv4.ip_forward=0', '--sysctl', 'net.ipv4.conf.all.forwarding=0',
      '--sysctl', 'net.ipv4.conf.default.forwarding=0', '--sysctl', 'net.ipv6.conf.all.forwarding=0',
      '--sysctl', 'net.ipv6.conf.default.forwarding=0', '--sysctl', 'net.ipv6.conf.all.disable_ipv6=1',
      '--sysctl', 'net.ipv6.conf.default.disable_ipv6=1'];
  }
  async function inspectContainer(name, image, expectedNetworks, signal) {
    const found = await cli(['container', 'inspect', name], { signal });
    let value; try { value = JSON.parse(found.stdout.toString())[0]; } catch { return false; }
    const host = value?.HostConfig;
    const sysctls = host?.Sysctls || {};
    return found.ok && value.Image === image && value.Config?.User === '10001:10001' &&
      host?.ReadonlyRootfs === true && host.Privileged === false &&
      JSON.stringify(host.CapDrop) === '["ALL"]' && !host.CapAdd?.length &&
      host.SecurityOpt?.includes('no-new-privileges=true') &&
      host.Memory === 2147483648 && host.MemorySwap === 2147483648 && host.PidsLimit === 128 &&
      host.NanoCpus === 2000000000 && host.LogConfig?.Type === 'none' &&
      host.NetworkMode === expectedNetworks[0] &&
      ['net.ipv4.ip_forward', 'net.ipv4.conf.all.forwarding', 'net.ipv4.conf.default.forwarding',
        'net.ipv6.conf.all.forwarding', 'net.ipv6.conf.default.forwarding'].every(key => sysctls[key] === '0') &&
      ['net.ipv6.conf.all.disable_ipv6', 'net.ipv6.conf.default.disable_ipv6'].every(key => sysctls[key] === '1') &&
      (name.endsWith('-installer') ? JSON.stringify(host.Dns) === '["127.0.0.1"]' : true) &&
      host.Tmpfs?.['/tmp'] === 'rw,nosuid,nodev,size=2g,mode=1777' &&
      !host.Binds?.length && !value.Mounts?.length && !host.Devices?.length &&
      !Object.keys(host.PortBindings || {}).length &&
      Object.keys(value.NetworkSettings?.Networks || {}).sort().join(',') === [...expectedNetworks].sort().join(',');
  }
  async function inspectSocketContainer(name, image, network, volume, readonly, signal) {
    const found = await cli(['container', 'inspect', name], { signal });
    let value; try { value = JSON.parse(found.stdout.toString())[0]; } catch { return false; }
    const host = value?.HostConfig;
    const mount = value?.Mounts?.[0];
    return found.ok && value.Image === image && value.Config?.User === '10001:10001' &&
      host?.Runtime === 'runc' && host.NetworkMode === network && host.ReadonlyRootfs === true && host.Privileged === false &&
      JSON.stringify(host.CapDrop) === '["ALL"]' && !host.CapAdd?.length && host.SecurityOpt?.includes('no-new-privileges=true') &&
      host.Memory === 2147483648 && host.MemorySwap === 2147483648 && host.PidsLimit === 128 &&
      host.NanoCpus === 2000000000 && host.LogConfig?.Type === 'none' && !host.Binds?.length && !host.Devices?.length &&
      !Object.keys(host.PortBindings || {}).length && value.Mounts.length === 1 && mount.Type === 'volume' && mount.Name === volume &&
      mount.Destination === '/relay-channel' && mount.RW === !readonly &&
      Object.keys(value.NetworkSettings?.Networks || {}).join(',') === network;
  }
  return {
    availability() { return { configured, operational: false, isolation_validated: false, transport: socketTransport ? 'unix' : 'tcp', lifecycle_scripts: false, quarantined, occupied }; },
    async runDevelopmentInstallation({ paths, sourceLockSha256 } = {}, session = {}, input, output) {
      const fail = code => ({ success: false, code, termination_confirmed: !quarantined });
      let validPaths = false;
      try {
        validPaths = Array.isArray(paths) && paths.length <= 2048 && new Set(paths).size === paths.length &&
          paths.every(value => typeof value === 'string' && registryPath(ORIGIN + value) === value);
      } catch {}
      if (!configured || quarantined || !validPaths || (socketTransport && !/^[a-f0-9]{64}$/.test(sourceLockSha256 || '')) || !input?.[Symbol.asyncIterator] || !output?.write || !output?.destroy) {
        input?.destroy?.(); return fail('remotion_registry_configuration_required');
      }
      if (occupied) { input.destroy?.(); return fail('remotion_busy'); }
      if (session.signal?.aborted) { input.destroy?.(); return fail('remotion_cancelled'); }
      occupied = true;
      const identifier = `relay-registry-${crypto.randomUUID()}`;
      const internal = `${identifier}-private`, external = `${identifier}-external`;
      const gateway = `${identifier}-gateway`, installer = `${identifier}-installer`;
      const volume = `${identifier}-channel`;
      const subnet = `172.${18 + crypto.randomInt(10)}.${crypto.randomInt(256)}`;
      const address = `${subnet}.2`;
      const abort = new AbortController();
      const cancel = () => abort.abort();
      session.signal?.addEventListener('abort', cancel, { once: true });
      const timer = setTimeout(cancel, timeout);
      const interrupted = new Promise(resolve => {
        if (abort.signal.aborted) resolve();
        else abort.signal.addEventListener('abort', resolve, { once: true });
      });
      let gatewayRun, installerRun, result = fail('remotion_registry_installation_failed');
      const command = async args => {
        if (abort.signal.aborted) throw new Error('cancelled');
        const executed = await cli(args, { signal: abort.signal });
        // A timed-out/aborted client cannot cancel an already dispatched
        // daemon mutation. Even a confirmed CLI close and empty inventory
        // cannot exclude a late create/connect, so never reuse this lane.
        if (!executed.ok && executed.reason && ['create', 'connect'].includes(args[1])) quarantined = true;
        if (!executed.ok) throw new Error('docker-phase-failed');
        return executed;
      };
      try {
        if (socketTransport) {
          await command(['volume', 'create', '--label', `relay.remotion.job=${identifier}`, volume]);
          const gatewayArgs = common(gateway, 'bridge');
          gatewayArgs.splice(gatewayArgs.indexOf('--dns'), 2);
          await command([...gatewayArgs, '--mount', `type=volume,source=${volume},target=/relay-channel`, '--entrypoint', '/usr/local/bin/node', options.gatewayImageId, '/opt/relay/sandbox/remotion-registry/gateway.cjs']);
          const installerArgs = common(installer, 'none');
          installerArgs.splice(installerArgs.indexOf('--dns'), 2);
          await command([...installerArgs, '--mount', `type=volume,source=${volume},target=/relay-channel,readonly`,
            '--env', 'RELAY_REGISTRY_GATEWAY_ADDRESS=127.0.0.1', '--env', 'RELAY_REGISTRY_TRANSPORT=unix',
            '--env', `RELAY_REGISTRY_SOURCE_LOCK_SHA256=${sourceLockSha256}`, '--env', 'RELAY_REGISTRY_EXPORT=1',
            '--entrypoint', '/usr/bin/python3', options.installerImageId, '/opt/relay/sandbox/remotion-registry/bootstrap.py']);
          if (!await inspectSocketContainer(gateway, options.gatewayImageId, 'bridge', volume, false, abort.signal) ||
              !await inspectSocketContainer(installer, options.installerImageId, 'none', volume, true, abort.signal)) throw new Error('socket-container-invalid');
        } else {
        await command(['network', 'create', '--driver', 'bridge', '--internal', '--subnet', `${subnet}.0/24`,
          '--opt', 'com.docker.network.bridge.enable_ip_masquerade=false', internal]);
        await command(['network', 'create', '--driver', 'bridge', external]);
        const networkInfo = await command(['network', 'inspect', internal]);
        const inspected = JSON.parse(networkInfo.stdout.toString())[0];
        if (inspected.Name !== internal || inspected.Internal !== true || inspected.EnableIPv6 !== false ||
            inspected.Driver !== 'bridge' || Object.keys(inspected.Containers || {}).length) throw new Error('network-invalid');
        const externalInfo = await command(['network', 'inspect', external]);
        const publicNetwork = JSON.parse(externalInfo.stdout.toString())[0];
        if (publicNetwork.Name !== external || publicNetwork.Internal !== false || publicNetwork.EnableIPv6 !== false ||
            publicNetwork.Driver !== 'bridge' || Object.keys(publicNetwork.Containers || {}).length) throw new Error('network-invalid');
        const gatewayArgs = common(gateway, internal, address);
        // Only gateway needs public DNS; installer receives loopback-only DNS.
        gatewayArgs.splice(gatewayArgs.indexOf('--dns'), 2);
        await command([...gatewayArgs, '--entrypoint', '/usr/local/bin/node', options.gatewayImageId, '/opt/relay/sandbox/remotion-registry/gateway.cjs']);
        await command(['network', 'connect', external, gateway]);
        await command([...common(installer, internal, `${subnet}.3`), '--env', `RELAY_REGISTRY_GATEWAY_ADDRESS=${address}`,
          '--env', 'RELAY_REGISTRY_EXPORT=1', '--entrypoint', '/usr/bin/python3', options.installerImageId,
          '/opt/relay/sandbox/remotion-registry/bootstrap.py']);
        if (!await inspectContainer(gateway, options.gatewayImageId, [internal, external], abort.signal) ||
            !await inspectContainer(installer, options.installerImageId, [internal], abort.signal)) throw new Error('container-invalid');
        }
        // The gateway emits readiness only after checking every visible
        // forwarding sysctl and successfully binding its private interface.
        let readyResolve;
        const ready = new Promise(resolve => { readyResolve = resolve; });
        let message = '';
        const readyOutput = new Writable({ write(chunk, encoding, next) {
          message += chunk.toString();
          if (message === '{"ready":true}\n') readyResolve(true);
          else if (message.length >= 15) readyResolve(false);
          next();
        } });
        gatewayRun = cli(['container', 'start', '--attach', '--interactive', gateway], {
          input: Readable.from([JSON.stringify(socketTransport ? { address: '127.0.0.1', paths, transport: 'unix' } : { address, paths })]), inputLimit: 1024 ** 2,
          output: readyOutput, limit: 1024, managedAttach: true, onFailure: cancel, duration: timeout + 30000,
        });
        // Unexpected gateway loss cancels installation; cleanup retains its
        // own unsignalled CLI calls so cancellation cannot skip removal.
        gatewayRun.then(() => { if (!abort.signal.aborted) abort.abort(); });
        if (!await Promise.race([ready, gatewayRun.then(() => false), interrupted.then(() => false)])) throw new Error('gateway-unavailable');
        installerRun = cli(['container', 'start', '--attach', '--interactive', installer], {
          input, output, limit: MAX_TRANSFER, managedAttach: true, onFailure: cancel, duration: timeout + 30000,
        });
        const transferred = await Promise.race([installerRun, interrupted.then(() => null)]);
        if (!transferred) throw new Error('installation-interrupted');
        if (!transferred.ok || transferred.bytes < 32) throw new Error('installer-failed');
        const inspectedExit = await command(['container', 'inspect', '--format', '{{json .State}}', installer]);
        const state = JSON.parse(inspectedExit.stdout.toString());
        if (state.Running !== false || state.Status !== 'exited' || state.ExitCode !== 0 || state.OOMKilled !== false) throw new Error('installer-exit-invalid');
        result = { success: true, termination_confirmed: true, size_bytes: transferred.bytes, development_only: true };
      } catch { /* Untrusted logs and metadata never enter responses. */ }
      finally {
        clearTimeout(timer); session.signal?.removeEventListener('abort', cancel);
        // Stop the actual daemon-side process first. Killing an attached CLI
        // cannot stop it and would destroy mutation-completion evidence.
        for (const name of [installer, gateway]) {
          if (!await remove('container', name)) quarantined = true;
        }
        try { input.destroy?.(); } catch { /* Stream disposal cannot skip cleanup. */ }
        for (const attached of [installerRun, gatewayRun].filter(Boolean)) {
          let barrier;
          const closed = await Promise.race([attached.then(() => true), new Promise(resolve => { barrier = setTimeout(() => resolve(false), grace); })]);
          clearTimeout(barrier);
          if (!closed) { quarantined = true; attached.forceTerminate(); }
          await attached;
        }
        const cleanup = socketTransport ? [['volume', volume]] : [['network', internal], ['network', external]];
        for (const [kind, name] of cleanup) {
          if (!await remove(kind, name)) quarantined = true;
        }
        occupied = false;
        if (quarantined) result = fail('remotion_registry_cleanup_unconfirmed');
        else if (!result.success && session.signal?.aborted) result = fail('remotion_cancelled');
      }
      return result;
    },
  };
}
module.exports = { createRegistryInstallerSandbox };

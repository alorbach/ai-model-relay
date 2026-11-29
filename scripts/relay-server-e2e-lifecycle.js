'use strict';
// Operator-smoke lifecycle helpers, separated so failures need no real daemon.
const { spawn } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

function minimalDockerEnvironment(platform = process.platform, environment = process.env) {
  return { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent',
    ...(platform === 'win32' && environment.SystemRoot ? { SystemRoot: environment.SystemRoot } : {}) };
}
function bounded(promise, milliseconds, message) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); })])
    .finally(() => clearTimeout(timer));
}
function listenLoopback(server) {
  return new Promise((resolve, reject) => {
    const cleanup = () => { server.removeListener('error', onError); server.removeListener('listening', onListening); };
    const onError = error => { cleanup(); reject(error); };
    const onListening = () => { cleanup(); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    try { server.listen(0, '127.0.0.1'); }
    catch (error) { onError(error); }
  });
}
function createDockerHarness({ dockerExecutable, host, spawnProcess = spawn, timeoutMs = 30000, killWaitMs = 2000,
  platform = process.platform, environment = process.env } = {}) {
  const names = new Set(), records = [];
  const env = minimalDockerEnvironment(platform, environment);
  function trackedSpawn(exe, args, options) {
    if (exe !== dockerExecutable) throw new Error('Unexpected smoke executable');
    if ((args.includes('create') || args.includes('run')) && args.includes('--name')) names.add(args[args.indexOf('--name') + 1]);
    const child = spawnProcess(exe, args, { ...options, env: { ...env }, shell: false, windowsHide: true });
    const record = { child, closed: false };
    record.closure = new Promise(resolve => {
      child.once('close', () => { record.closed = true; resolve(); });
      // A spawn error without a PID created no OS process to wait for.
      child.once('error', () => { if (!child.pid) { record.closed = true; resolve(); } });
    });
    records.push(record);
    return child;
  }
  function cli(args, max = 1024 ** 2) {
    return new Promise((resolve, reject) => {
      let child, timer, killTimer, settled = false, stopped = false;
      const parts = []; let size = 0;
      const finish = (error, result) => {
        if (settled) return;
        settled = true; clearTimeout(timer); clearTimeout(killTimer);
        if (error) reject(error); else resolve(result);
      };
      const stop = () => {
        if (stopped || settled) return;
        stopped = true;
        killTimer = setTimeout(() => {
          // kill() is only a request. Preserve unconfirmed termination in the
          // record and do not let inherited pipe handles keep this script alive.
          child.unref?.();
          child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy();
          finish(new Error('Docker CLI termination unconfirmed'));
        }, killWaitMs);
        try { child.kill('SIGKILL'); } catch {}
      };
      try {
        child = trackedSpawn(dockerExecutable, ['--host', host, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
        timer = setTimeout(stop, timeoutMs);
        child.stdout.on('data', bytes => { size += bytes.length; if (size <= max) parts.push(bytes); else stop(); });
        child.stderr.on('data', () => {});
        child.once('error', () => { if (child.pid) stop(); else finish(new Error('Docker executable failed')); });
        child.once('close', code => { if (code === 0 && !stopped && size <= max) finish(null, Buffer.concat(parts)); else finish(new Error('Docker acceptance operation failed')); });
      } catch { finish(new Error('Docker executable failed')); }
    });
  }
  async function waitChildren(waitMs = 10000) {
    await bounded(Promise.all(records.map(record => record.closure)), waitMs, 'Docker CLI child closure unconfirmed');
    if (records.some(record => !record.closed)) throw new Error('Docker CLI child closure unconfirmed');
  }
  return { cli, trackedSpawn, names, waitChildren };
}

async function cleanupAcceptance({ server, harness, root, report, removeRoot = fs.rm, shutdownWaitMs = 10000, childWaitMs = 10000 }) {
  const errors = [];
  report.server_shutdown_confirmed = false;
  report.own_containers_removed = false;
  report.all_docker_cli_children_exited = false;
  report.temporary_root_removed = false;
  try {
    if (server) await bounded(Promise.resolve().then(() => server.prepareShutdown()), shutdownWaitMs, 'Server shutdown unconfirmed');
    report.server_shutdown_confirmed = true;
  } catch { errors.push('Server shutdown unconfirmed'); }
  let allAbsent = true;
  report.own_containers_created = harness.names.size;
  for (const name of harness.names) {
    const list = ['container', 'ls', '--all', '--filter', 'name=^/' + name + '$', '--format', '{{.ID}}'];
    let present = true;
    try { present = !!(await harness.cli(list)).toString().trim(); }
    catch { errors.push('Container initial presence check failed'); }
    if (present) {
      try { await harness.cli(['container', 'rm', '--force', name]); }
      catch { errors.push('Container removal failed'); }
    }
    try {
      if ((await harness.cli(list)).toString().trim()) { allAbsent = false; errors.push('Owned container still present'); }
    } catch { allAbsent = false; errors.push('Container absence unconfirmed'); }
  }
  report.own_containers_removed = allAbsent;
  // Always drain children, even if shutdown or any individual removal failed.
  try { await harness.waitChildren(childWaitMs); report.all_docker_cli_children_exited = true; }
  catch { errors.push('Docker CLI child closure unconfirmed'); }
  if (root === undefined) report.temporary_root_not_created = true;
  else if (report.server_shutdown_confirmed && report.own_containers_removed && report.all_docker_cli_children_exited) {
    const resolved = path.resolve(root);
    if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith('relay-server-e2e-')) errors.push('Unsafe temporary root');
    else {
      try { await removeRoot(resolved, { recursive: true, force: true }); report.temporary_root_removed = true; }
      catch { errors.push('Temporary root removal failed'); }
    }
  } else {
    report.temporary_root_retained_reason = 'Shutdown, owned-container absence or Docker CLI termination unconfirmed';
    report.temporary_root_retained_path = root;
  }
  if (errors.length) report.cleanup_errors = errors;
  return errors;
}
module.exports = { minimalDockerEnvironment, createDockerHarness, cleanupAcceptance, listenLoopback };

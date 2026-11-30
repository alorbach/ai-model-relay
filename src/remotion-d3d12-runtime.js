'use strict';

const { spawn } = require('node:child_process');

function daemonMutationUncertain(args, reason, closeConfirmed) {
  const readonly = args[0] === 'version' || (['container', 'network', 'image'].includes(args[0]) && ['inspect', 'ls'].includes(args[1]));
  return !readonly && Boolean(reason || !closeConfirmed);
}

function runBounded(executable, args, { input, timeout = 20000, closeGrace = 3000, stdoutLimit = 2 * 1024 ** 2,
  signal, env, start = spawn } = {}) {
  if (signal?.aborted) return Promise.resolve({ ok: false, closed: true, status: null, reason: 'interrupted_before_spawn', stdout: Buffer.alloc(0), stderr: '' });
  return new Promise(resolve => {
    let child, deadline, closeDeadline, reason, stdoutBytes = 0, stderrBytes = 0, finished = false;
    const stdout = [], stderr = [];
    function finish(closed, status) {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      clearTimeout(closeDeadline);
      signal?.removeEventListener('abort', interrupt);
      resolve({ ok: closed && status === 0 && !reason, closed, status, reason,
        stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString('utf8') });
    }
    function stop(why) {
      if (reason) return;
      reason = why;
      try { child.kill('SIGKILL'); } catch {}
      closeDeadline = setTimeout(() => {
        for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.destroy();
        child.unref();
        finish(false, null);
      }, closeGrace);
    }
    function interrupt() { stop('interrupted'); }
    try {
      child = start(executable, args, { env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      reason = 'spawn_failed';
      finish(true, null);
      return;
    }
    child.once('error', () => stop('spawn_failed'));
    child.once('close', (status, terminatedBy) => {
      reason ||= terminatedBy || undefined;
      finish(true, status);
    });
    child.stdout.on('data', bytes => {
      stdoutBytes += bytes.length;
      if (stdoutBytes > stdoutLimit) stop('output_limit');
      else stdout.push(bytes);
    });
    child.stderr.on('data', bytes => {
      stderrBytes += bytes.length;
      if (stderrBytes <= 16384) stderr.push(bytes);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    deadline = setTimeout(() => stop('timeout'), timeout);
    signal?.addEventListener('abort', interrupt, { once: true });
  });
}

async function cleanupNamed(items, list, remove) {
  const pending = [];
  for (const name of items) {
    const previous = await list(name);
    if (!previous.ok || previous.stdout) await remove(name);
    const remaining = await list(name);
    if (!remaining.ok || remaining.stdout) pending.push(name);
  }
  return pending;
}

module.exports = { runBounded, cleanupNamed, daemonMutationUncertain };

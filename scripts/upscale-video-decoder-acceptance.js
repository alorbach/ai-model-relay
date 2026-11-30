'use strict';
// CPU-only real decoder acceptance. Never imports or calls the GPU worker.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { minimalDockerEnvironment } = require('./relay-server-e2e-lifecycle');
const { EXPERIMENT_IMAGE } = require('../src/upscale-video-sandbox');
const verifier = require('../src/upscale-video-verifier');

async function runAcceptance({ docker, output, processObject = process, spawnProcess = spawn,
  commandTimeoutMs = 15000, executionTimeoutMs = 45000, closeGraceMs = 2000,
  writeReport = (file, report) => fs.writeFileSync(file, JSON.stringify(report, null, 2) + '\n') }) {
  assert.ok(path.isAbsolute(docker || '') && path.isAbsolute(output || ''), 'Absolute Docker executable and report paths required');
  const host = process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
  const name = 'relay-video-cpu-acceptance-' + crypto.randomUUID();
  const program = fs.readFileSync(path.join(__dirname, 'upscale-video-decoder-cases.py'), 'utf8');
  const records = [];
  const report = { state: 'failed_closed', image_id: EXPERIMENT_IMAGE, gpu_requested: false,
    started_at: new Date().toISOString(),
    fixture_program_sha256: crypto.createHash('sha256').update(program).digest('hex'),
    production_activation: false, container_name: name, cli: records, received_signals: [] };
  let attempted = false, interrupted = false, cleaning = false, active;
  const onSignal = signal => {
    interrupted = true; report.received_signals.push(signal);
    // Repeated signals never exit or bypass cleanup. Let create finish within
    // its deadline: interrupting a daemon mutation is not rollback evidence.
    if (!cleaning && active?.operation !== 'container create') active?.stop('interrupted');
  };
  const onInterrupt = () => onSignal('SIGINT'), onTerminate = () => onSignal('SIGTERM');
  processObject.on('SIGINT', onInterrupt); processObject.on('SIGTERM', onTerminate);
  function cli(args, input, timeout = commandTimeoutMs) {
    if (interrupted && !cleaning) return Promise.reject(new Error('Acceptance interrupted'));
    return new Promise(resolve => {
      const record = { operation: args.slice(0, 2).join(' '), exit_code: null, signal: null,
        error_code: null, stdout_bytes: 0, stderr_bytes: 0, close_confirmed: false };
      records.push(record);
      let child, timer, grace, settled = false, reason;
      const chunks = [];
      const finish = () => {
        if (settled) return;
        settled = true; clearTimeout(timer); clearTimeout(grace);
        if (active?.record === record) active = undefined;
        resolve({ status: record.exit_code, error: record.error_code, reason,
          stdout: Buffer.concat(chunks), close_confirmed: record.close_confirmed });
      };
      const stop = why => {
        if (settled || reason) return;
        reason = why; record.stop_reason = why;
        grace = setTimeout(() => {
          child?.unref?.(); child?.stdin?.destroy(); child?.stdout?.destroy(); child?.stderr?.destroy();
          finish();
        }, closeGraceMs);
        try { child?.kill('SIGKILL'); } catch {}
      };
      try {
        child = spawnProcess(docker, ['--host', host, ...args], { stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true, shell: false, env: minimalDockerEnvironment() });
        record.pid = child.pid;
        active = { operation: record.operation, record, stop };
        child.stdout.on('data', bytes => {
          record.stdout_bytes += bytes.length;
          if (record.stdout_bytes <= 1024 ** 2) chunks.push(Buffer.from(bytes)); else stop('stdout_limit');
        });
        child.stderr.on('data', bytes => { record.stderr_bytes += bytes.length; if (record.stderr_bytes > 1024 ** 2) stop('stderr_limit'); });
        child.stdout.on('error', () => stop('stream_error'));
        child.stderr.on('error', () => stop('stream_error'));
        child.stdin.on('error', () => stop('stdin_error'));
        child.once('error', error => {
          record.error_code = error.code || 'spawn_error';
          if (!child.pid) { record.close_confirmed = true; finish(); } else stop('spawn_error');
        });
        child.once('close', (code, signal) => {
          record.close_confirmed = true; record.exit_code = code; record.signal = signal || null; finish();
        });
        timer = setTimeout(() => stop('timeout'), timeout);
        child.stdin.end(input);
      } catch (error) {
        record.error_code = error.code || 'spawn_error';
        if (!child) { record.close_confirmed = true; finish(); } else stop('spawn_error');
      }
    });
  }
  const successful = result => result.status === 0 && !result.error && !result.reason && result.close_confirmed;
  try {
    const image = await cli(['image', 'inspect', EXPERIMENT_IMAGE, '--format', '{{.Id}}']);
    assert.ok(successful(image)); assert.equal(image.stdout.toString().trim(), EXPERIMENT_IMAGE);
    const args = ['container', 'create', '--interactive', '--name', name, '--pull', 'never', '--runtime', 'runc',
      '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges=true', '--cpus', '2', '--memory', '1g', '--memory-swap', '1g',
      '--pids-limit', '64', '--ulimit', 'core=0', '--ulimit', 'fsize=134217728:134217728', '--log-driver', 'none',
      '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=256m,mode=1777', '--env', 'NVIDIA_VISIBLE_DEVICES=void',
      '--env', 'OMP_NUM_THREADS=1', '--env', 'OPENBLAS_NUM_THREADS=1',
      '--entrypoint', '/usr/local/bin/python', EXPERIMENT_IMAGE, '-I', '-c', program];
    report.create_args = args;
    // Persist the owned name before the first mutation so a forced termination
    // leaves an inspectable failed report instead of stale passed evidence.
    report.phase = 'creating';
    writeReport(output, report);
    attempted = true;
    const created = await cli(args);
    assert.ok(successful(created)); assert.match(created.stdout.toString(), /^[a-f0-9]{64}\s*$/);
    const execution = await cli(['container', 'start', '--attach', '--interactive', name], verifier, executionTimeoutMs);
    try { report.decoder = JSON.parse(execution.stdout.toString()); } catch {}
    const inspected = await cli(['container', 'inspect', '--format', '{{json .State}}', name]);
    assert.ok(successful(inspected)); report.container_state = JSON.parse(inspected.stdout.toString());
    assert.ok(successful(execution));
    assert.equal(report.container_state.Running, false); assert.equal(report.container_state.ExitCode, 0);
    assert.equal(report.container_state.OOMKilled, false); assert.equal(report.decoder?.state, 'passed');
    assert.equal(report.decoder.verifier_sha256, crypto.createHash('sha256').update(verifier).digest('hex'));
    report.tests_passed = true;
  } catch (error) {
    report.error = error.code || error.name;
  } finally {
    cleaning = true;
    try {
      if (attempted) {
        const removed = await cli(['container', 'rm', '--force', name]);
        report.removal_exit_code = removed.status;
        const inventory = await cli(['container', 'ls', '--all', '--filter', 'name=^/' + name + '$', '--format', '{{.ID}}']);
        report.container_absence_confirmed = successful(inventory) && inventory.stdout.toString().trim() === '';
      }
      report.all_cli_exits_confirmed = records.every(record => record.close_confirmed);
      report.interrupted = interrupted;
      // Timed-out create can still be pending in the daemon after client exit.
      report.create_completion_confirmed = records.filter(record => record.operation === 'container create')
        .every(record => record.close_confirmed && record.exit_code === 0 && !record.stop_reason && !record.error_code);
      if (report.tests_passed && !interrupted && report.container_absence_confirmed && report.all_cli_exits_confirmed && report.create_completion_confirmed) report.state = 'passed';
      report.observed_at = new Date().toISOString();
      report.phase = 'finished';
      writeReport(output, report);
    } finally {
      processObject.removeListener('SIGINT', onInterrupt); processObject.removeListener('SIGTERM', onTerminate);
    }
  }
  return report;
}
module.exports = { runAcceptance };
if (require.main === module) {
  const [docker, output] = process.argv.slice(2);
  runAcceptance({ docker, output }).then(report => {
    console.log(JSON.stringify({ state: report.state, report: output, scope: 'CPU decoder only; no CUDA/shared-queue release acceptance' }));
    if (report.state !== 'passed') process.exitCode = 1;
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}

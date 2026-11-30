'use strict';

// Manual synthetic acceptance only. No Relay import, flags, uploaded media,
// host-Python launch, image pulling, bind mounts or production activation.
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const NO_GPU_PROBE = [
  'import json, runpy, sys, torch',
  'available = torch.cuda.is_available()',
  'print(json.dumps({"probe": "cuda_visibility", "available": available}), file=sys.stderr, flush=True)',
  'if available: sys.exit(2)',
  'sys.path.insert(0, "/opt/relay")',
  'sys.argv = ["/opt/relay/experiment.py", "2"]',
  'runpy.run_path("/opt/relay/experiment.py", run_name="__main__")',
].join('\n');

function acceptance(image, mode = 'gpu') {
  if (!/^sha256:[0-9a-f]{64}$/.test(image || '')) throw new Error('immutable_local_image_id_required');
  if (!['gpu', 'no-gpu'].includes(mode)) throw new Error('experiment_mode_invalid');
  const name = `relay-upscale-experiment-${randomUUID()}`;
  const cliChildren = [];
  const call = (operation, args, timeout = 30000) => {
    const child = spawnSync('docker', args, {
      encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 1024 * 1024,
    });
    cliChildren.push({ operation, pid: child.pid || null, exit_code: child.status,
      signal: child.signal || null, error: child.error ? child.error.code : null,
      termination_confirmed: Number.isInteger(child.status) || !!child.signal ||
        (!child.pid && !!child.error && ['ENOENT', 'EACCES'].includes(child.error.code)) });
    return child;
  };
  let outcome = { state: 'failed_closed', image, mode, termination_confirmed: false };
  let cleanupConfirmed = false;
  try {
    const createArgs = ['create', '--name', name, '--pull=never', '--network=none',
      '--read-only', '--user=10001:10001', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--ipc=private', '--pids-limit=64', '--cpus=2', '--memory=3g', '--memory-swap=3g',
      ...(mode === 'gpu' ? ['--gpus=all'] : ['--env=NVIDIA_VISIBLE_DEVICES=void']),
      '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=536870912,uid=10001,gid=10001,mode=700',
      '--env=RELAY_UPSCALE_PROTOTYPE=offline-container-experiment',
      '--env=OMP_NUM_THREADS=2', '--entrypoint=/usr/local/bin/python',
      image, ...(mode === 'gpu' ? ['/opt/relay/experiment-acceptance.py'] : ['-c', NO_GPU_PROBE])];
    outcome.container_create_argv = createArgs;
    const created = call('create', createArgs);
    if (created.error || created.status !== 0) throw new Error('container_create_failed');
    const started = call('start_attach', ['start', '--attach', name], 240000);
    outcome.output_bytes = Buffer.byteLength(started.stdout || '', 'utf8');
    outcome.worker_cli_exit_code = started.status;
    const checked = call('inspect_exit', ['container', 'inspect', '--format', '{{json .State}}', name]);
    if (checked.error || checked.status !== 0) throw new Error('container_exit_unconfirmed');
    const state = JSON.parse(checked.stdout.trim());
    outcome.daemon_state_before_removal = state;
    const expectedExit = mode === 'gpu' ? 0 : 1;
    if (started.error || started.status !== expectedExit || state.Running !== false ||
        state.ExitCode !== expectedExit || state.OOMKilled !== false) {
      throw new Error('container_exit_failed');
    }
    if (mode === 'no-gpu') {
      const diagnostics = (started.stderr || '').trim().split(/\r?\n/).map(line => {
        try { return JSON.parse(line); } catch (_) { return null; }
      }).filter(Boolean);
      outcome.no_gpu_diagnostics = diagnostics;
      const probe = diagnostics.find(item => item.probe === 'cuda_visibility');
      const failure = diagnostics.find(item => item.state === 'failed_closed' &&
        item.error_class === 'CudaRequiredError' && item.code === 'cuda_required');
      if (outcome.output_bytes !== 0 || !probe || probe.available !== false || !failure) {
        throw new Error('no_gpu_rejection_unproved');
      }
      Object.assign(outcome, { state: 'passed', scenario: 'no_gpu_fails_closed',
        cuda_available: false, diagnostic: failure });
    } else {
      const report = JSON.parse(started.stdout.trim());
      if (report.state !== 'passed' || !Array.isArray(report.cases) || report.cases.length !== 4) {
        throw new Error('acceptance_report_invalid');
      }
      Object.assign(outcome, { state: 'passed', gpu: report.gpu, torch: report.torch,
        cuda: report.cuda, pyav: report.pyav, ffmpeg: report.ffmpeg, cases: report.cases });
    }
  } catch (error) {
    outcome.error = error.message;
  } finally {
    // The CLI timeout alone does not terminate a daemon-owned container.
    const removed = call('remove', ['rm', '--force', name]);
    const inspected = call('inspect_absence', ['container', 'inspect', name]);
    cleanupConfirmed = !removed.error && removed.status === 0 && !inspected.error &&
      inspected.status !== 0 && /No such (object|container)/i.test(inspected.stderr);
    outcome.removal = { remove_exit_code: removed.status, independent_inspect_exit_code: inspected.status,
      absence_diagnostic: cleanupConfirmed ? inspected.stderr.trim() : null, confirmed: cleanupConfirmed };
    outcome.cli_children = cliChildren;
    outcome.cli_children_termination_confirmed = cliChildren.every(child => child.termination_confirmed);
    cleanupConfirmed = cleanupConfirmed && outcome.cli_children_termination_confirmed;
    outcome.termination_confirmed = cleanupConfirmed;
  }
  if (!cleanupConfirmed) Object.assign(outcome, { state: 'failed_closed', error: 'container_cleanup_unconfirmed',
    termination_confirmed: false });
  return outcome;
}

if (require.main === module) {
  let result;
  try {
    if (process.argv.length !== 3 && !(process.argv.length === 4 && process.argv[3] === '--no-gpu')) {
      throw new Error('usage_image_id_and_optional_no_gpu_only');
    }
    result = acceptance(process.argv[2], process.argv[3] === '--no-gpu' ? 'no-gpu' : 'gpu');
    result.reproduce_argv = ['node', 'sandbox/upscale/experiment-run.cjs', process.argv[2],
      ...(process.argv[3] ? [process.argv[3]] : [])];
  }
  catch (error) { result = { state: 'failed_closed', error: error.message }; }
  console.log(JSON.stringify(result, null, 2));
  if (result.state !== 'passed') process.exitCode = 1;
}

module.exports = { acceptance };

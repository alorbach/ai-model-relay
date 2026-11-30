'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { createSafeAssetPaths } = require('./asset-paths');
const { selectVariant } = require('./model-variant');

function createCpuVerifier({ docker, image, script, spawnProcess = spawn, platform = process.platform,
  expectedModel, memoryGiB = 3, timeoutMs = 120000, cliTimeoutMs = 10000, stopGraceMs = 1000 }) {
  if (!path.isAbsolute(docker || '') || !/^sha256:[a-f0-9]{64}$/.test(image || '') ||
      !Buffer.isBuffer(script) || !script.length || script.length > 1024 ** 2 ||
      !Number.isInteger(memoryGiB) || memoryGiB < 3 || memoryGiB > 8 ||
      ![timeoutMs, cliTimeoutMs, stopGraceMs].every(value => Number.isSafeInteger(value) && value > 0)) throw Error('Invalid CPU verification configuration');
  const host = platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
  function cli(args, { input, timeout = cliTimeoutMs } = {}) {
    return new Promise(resolve => {
      let child, timer, stopTimer, done = false, closed = false, reason = '', size = 0, errors = 0;
      const output = [];
      const finish = (code, confirmed) => {
        if (done) return;
        done = true; clearTimeout(timer); clearTimeout(stopTimer);
        if (!confirmed) {
          // A client that ignores kill must not retain Node's event loop after
          // the bounded grace period. This is failure evidence, never success.
          try { child?.unref?.(); } catch {}
        }
        resolve({ ok: code === 0 && !reason && confirmed, closed: confirmed, reason,
          stdout: Buffer.concat(output).toString('utf8') });
      };
      const stop = why => {
        if (done) return;
        reason ||= why;
        stopTimer ||= setTimeout(() => finish(-1, !child || closed), stopGraceMs);
        try { child?.kill('SIGKILL'); } catch {}
        child?.stdin?.destroy(); child?.stdout?.destroy(); child?.stderr?.destroy();
        if (!child) finish(-1, true);
      };
      try {
        child = spawnProcess(docker, ['--host', host, ...args], { shell: false, windowsHide: true,
          env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent',
            ...(platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) },
          stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
        timer = setTimeout(() => stop('timeout'), timeout);
        child.once('error', () => stop('cli_error'));
        child.once('close', code => { closed = true; finish(code, true); });
        child.stdout.on('data', chunk => { size += chunk.length; if (size > 1024 ** 2) stop('output_limit'); else output.push(Buffer.from(chunk)); });
        child.stderr.on('data', chunk => { errors += chunk.length; if (errors > 1024 ** 2) stop('output_limit'); });
        child.stdin?.on('error', () => stop('input_error'));
        if (input) child.stdin.end(input);
      } catch { stop('cli_error'); }
    });
  }
  return async function verify() {
    const name = `relay-asr-cpu-${crypto.randomUUID()}`;
    let allClosed = true, removed = false, result = { success: false, code: 'cpu_verification_failed' };
    const command = async (args, options) => {
      const value = await cli(args, options); allClosed &&= value.closed; return value;
    };
    try {
      const created = await command(['container', 'create', '--name', name, '--interactive', '--pull', 'never', '--runtime', 'runc',
        '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true',
        '--cpus', '2', '--memory', `${memoryGiB}g`, '--memory-swap', `${memoryGiB}g`, '--pids-limit', '64', '--log-driver', 'none',
        '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777', '--env', 'NVIDIA_VISIBLE_DEVICES=void',
        '--env', 'CUDA_VISIBLE_DEVICES=', '--env', 'HF_HUB_OFFLINE=1', '--env', 'TRANSFORMERS_OFFLINE=1',
        '--entrypoint', '/usr/bin/python3', image, '-']);
      if (!created.ok || !/^[a-f0-9]{64}\s*$/.test(created.stdout)) throw Error('create_failed');
      const run = await command(['container', 'start', '--attach', '--interactive', name], { input: script, timeout: timeoutMs });
      if (!run.ok) throw Error(run.reason || 'execution_failed');
      const inspected = await command(['container', 'inspect', '--format', '{{json .State}}', name]);
      const state = JSON.parse(inspected.stdout);
      if (!inspected.ok || state.Running !== false || state.Status !== 'exited' || state.ExitCode !== 0 || state.OOMKilled !== false) throw Error('exit_unconfirmed');
      const verified = JSON.parse(run.stdout);
      if (verified.device !== 'cpu' || verified.cpu_model_loaded !== true || verified.model_sha256_verified !== true ||
          verified.gpu_devices_present !== false || verified.gpu_tested !== false || verified.runtime_evidence_granted !== false) throw Error('invalid_verification_output');
      if (expectedModel && (verified.repository !== expectedModel.repository || verified.revision !== expectedModel.revision ||
          verified.model_lock_sha256 !== expectedModel.sha256 || verified.model_file_mode !== '0444' ||
          verified.model_owner_uid !== 0 || verified.model_directory_mode !== '0555' ||
          verified.model_directory_owner_uid !== 0 || verified.runtime_uid !== 10001)) {
        throw Error('unexpected_verified_model');
      }
      result = { success: true, ...verified };
    } catch { /* Fail closed; no raw parser/dependency diagnostics become evidence. */ }
    finally {
      const removal = await command(['container', 'rm', '--force', name]);
      const inventory = await command(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}']);
      removed = inventory.ok && inventory.stdout.trim() === '';
      // Missing close evidence can race a delayed create even after apparent
      // removal. Every CLI, including rm/inventory, must independently close.
      if (!removed || !allClosed) result = { success: false, code: 'cpu_verification_termination_unconfirmed' };
      result.termination_confirmed = removed && allClosed;
      result.container_removed = removed;
      result.cli_close_confirmed = allClosed;
      result.removal_command_succeeded = removal.ok;
      result.container_name = name;
    }
    return result;
  };
}

async function main() {
  const root = __dirname;
  const variant = selectVariant(process.argv.slice(2));
  const outputDirectory = variant?.directory || root;
  const safe = createSafeAssetPaths(path.resolve(root, '..', '..', '..'));
  const receipt = JSON.parse(fs.readFileSync(safe.assertPath(path.join(outputDirectory, 'image.receipt.json')), 'utf8'));
  const lockBytes = fs.readFileSync(safe.assertPath(path.join(outputDirectory, 'model.lock.json')));
  const { repository, revision } = JSON.parse(lockBytes);
  const lockSha256 = crypto.createHash('sha256').update(lockBytes).digest('hex');
  if (receipt.source_sha256?.['model.lock.json'] !== lockSha256 ||
      (variant && (receipt.model_id !== variant.id || receipt.repository !== repository ||
        receipt.revision !== revision || variant.sha256 !== lockSha256))) {
    throw Error('Image receipt does not match the pinned model lock');
  }
  const script = fs.readFileSync(safe.assertPath(path.join(root, 'verify-cpu.py')));
  const docker = process.env.ASR_PROVISION_DOCKER || 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe';
  const memoryGiB = variant?.memoryGiB ?? 3;
  const result = await createCpuVerifier({ docker, image: receipt.image_id, script, memoryGiB,
    expectedModel: { repository, revision, sha256: lockSha256 } })();
  const output = { image_id: receipt.image_id, model_id: variant?.id ?? 'whisper-small',
    memory_limit_gib: memoryGiB,
    verification_script_sha256: crypto.createHash('sha256').update(script).digest('hex'),
    verification_harness_sha256: crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'),
    ...result };
  if (!result.success || !result.termination_confirmed) {
    await safe.writeFile(path.join(outputDirectory, 'cpu-verification.failure.json'), JSON.stringify(output, null, 2) + '\n');
    console.error(JSON.stringify(output)); process.exitCode = 1; return;
  }
  await safe.writeFile(path.join(outputDirectory, 'cpu-verification.receipt.json'), JSON.stringify(output, null, 2) + '\n');
  console.log(JSON.stringify(output, null, 2));
}
module.exports = { createCpuVerifier };
if (require.main === module) main().catch(() => { console.error('CPU verification failed'); process.exitCode = 1; });

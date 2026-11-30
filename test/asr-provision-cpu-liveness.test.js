'use strict';
const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const { createCpuVerifier } = require('../sandbox/asr/provision-whisper-small/verify-cpu');
if (process.argv[2] === '--probe') {
  const verify = createCpuVerifier({ docker: process.execPath, image: `sha256:${'a'.repeat(64)}`,
    script: Buffer.from('synthetic script'), cliTimeoutMs: 1000, stopGraceMs: 50,
    spawnProcess(command, args, options) {
      const hangs = args[3] === 'create';
      const child = spawn(process.execPath, ['-e', hangs ? 'setInterval(() => {}, 1000)' : 'process.stdout.write("")'], options);
      if (hangs) {
        console.log(JSON.stringify({ own_test_child_pid: child.pid }));
        child.kill = () => true; // Real live process deliberately ignores this harness's kill request.
      }
      return child;
    } });
  verify().then(result => {
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.termination_confirmed, false);
    console.log(JSON.stringify({ liveness_probe_completed: true, result }));
    // Deliberately do not call process.exit: unref must allow natural exit.
  }).catch(error => { console.error(error); process.exitCode = 1; });
} else {
  const probe = spawnSync(process.execPath, [__filename, '--probe'], { encoding: 'utf8', timeout: 5000 });
  const lines = String(probe.stdout || '').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  try {
    assert.strictEqual(probe.error, undefined, 'Verifier remained alive after its bounded stop grace');
    assert.strictEqual(probe.status, 0, probe.stderr);
    assert(lines.some(line => line.liveness_probe_completed === true));
    assert(lines.some(line => Number.isInteger(line.own_test_child_pid)));
    console.log('ASR CPU verification real-process liveness test passed');
  } finally {
    // Kill only the exact long-lived process created and reported by this probe.
    for (const line of lines) if (Number.isInteger(line.own_test_child_pid)) {
      try { process.kill(line.own_test_child_pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }
}

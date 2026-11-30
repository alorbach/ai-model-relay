'use strict';
const assert = require('assert');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createCpuVerifier } = require('../sandbox/asr/provision-whisper-small/verify-cpu');
const verified = { device: 'cpu', cpu_model_loaded: true, model_sha256_verified: true,
  gpu_devices_present: false, gpu_tested: false, runtime_evidence_granted: false };
async function fixture(behavior = {}) {
  const calls = [];
  const verify = createCpuVerifier({ docker: process.execPath, image: `sha256:${'a'.repeat(64)}`, script: Buffer.from('synthetic script'),
    expectedModel: behavior.expectedModel, memoryGiB: behavior.memoryGiB,
    timeoutMs: 20, cliTimeoutMs: 20, stopGraceMs: 10, platform: 'linux', spawnProcess(command, args, options) {
      calls.push(args);
      assert.strictEqual(options.shell, false);
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdin.resume(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      const verb = args[3];
      child.kill = () => { if (!behavior.noClose || verb !== 'start') process.nextTick(() => child.emit('close', -1)); return true; };
      const finish = (output, code = 0) => { child.stdout.end(output); child.stderr.end(); child.emit('close', code); };
      process.nextTick(() => {
        if (verb === 'create') finish(behavior.createFail ? '' : 'a'.repeat(64), behavior.createFail ? 1 : 0);
        else if (verb === 'start') {
          if (!behavior.hang) finish(behavior.invalid ? '{}' : JSON.stringify({ ...verified, ...behavior.modelOutput }));
        }
        else if (verb === 'inspect') finish(JSON.stringify({ Running: false, Status: 'exited', ExitCode: 0, OOMKilled: false }));
        else if (verb === 'rm') finish(behavior.rmFail ? '' : args.at(-1), behavior.rmFail ? 1 : 0);
        else if (verb === 'ls') finish(behavior.remaining ? 'container-id' : '');
      });
      return child;
    } });
  return { result: await verify(), calls };
}
(async () => {
  let { result, calls } = await fixture();
  assert.strictEqual(result.success, true);
  assert.strictEqual(result.termination_confirmed, true);
  assert(calls.some(args => args[3] === 'rm'));
  assert(calls.some(args => args[3] === 'ls'));
  const create = calls.find(args => args[3] === 'create');
  assert(create.includes('runc') && create.includes('NVIDIA_VISIBLE_DEVICES=void') && create.includes('CUDA_VISIBLE_DEVICES='));
  assert(!create.includes('--gpus'));
  const expectedModel = { repository: 'owner/model', revision: 'a'.repeat(40), sha256: 'b'.repeat(64) };
  const modelOutput = { repository: expectedModel.repository, revision: expectedModel.revision,
    model_lock_sha256: expectedModel.sha256, model_file_mode: '0444', model_owner_uid: 0,
    model_directory_mode: '0555', model_directory_owner_uid: 0, runtime_uid: 10001 };
  ({ result, calls } = await fixture({ expectedModel, modelOutput, memoryGiB: 8 }));
  assert.strictEqual(result.success, true);
  assert(calls.find(args => args[3] === 'create').includes('8g'));
  ({ result } = await fixture({ expectedModel, modelOutput: { ...modelOutput, model_lock_sha256: 'c'.repeat(64) } }));
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.termination_confirmed, true);
  ({ result } = await fixture({ expectedModel, modelOutput: { ...modelOutput, model_file_mode: '0555' } }));
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.termination_confirmed, true);
  for (const behavior of [{ hang: true }, { hang: true, noClose: true }, { remaining: true, rmFail: true }, { createFail: true }, { invalid: true }]) {
    ({ result, calls } = await fixture(behavior));
    assert.strictEqual(result.success, false);
    assert(calls.some(args => args[3] === 'rm'));
    assert(calls.some(args => args[3] === 'ls'));
    assert.strictEqual(result.termination_confirmed, !(behavior.noClose || behavior.remaining));
  }
  ({ result } = await fixture({ rmFail: true }));
  assert.strictEqual(result.success, true);
  assert.strictEqual(result.removal_command_succeeded, false);
  console.log('ASR CPU provisioning cleanup tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });

'use strict';
// Fault injection only: no Docker, media decoder or GPU process is started.
const assert = require('assert/strict');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { runAcceptance } = require('../scripts/upscale-video-decoder-acceptance');
const { EXPERIMENT_IMAGE } = require('../src/upscale-video-sandbox');
const verifier = require('../src/upscale-video-verifier');

async function test(mode) {
  const signals = new EventEmitter(), calls = [], killed = [];
  let written;
  const spawnProcess = (executable, raw, options) => {
    const args = raw.slice(2), operation = args.slice(0, 2).join(' ');
    calls.push(operation);
    assert.equal(options.shell, false); assert.equal(options.env.DOCKER_HOST, undefined);
    if (operation === 'container create') {
      assert.ok(args.includes('runc')); assert.ok(args.includes('NVIDIA_VISIBLE_DEVICES=void'));
      assert.equal(args.includes('--gpus'), false); assert.equal(args.includes('--mount'), false);
    }
    const child = new EventEmitter();
    child.pid = 1000 + calls.length;
    child.stdin = new PassThrough(); child.stdin.resume(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.unref = () => {};
    let closed = false;
    const finish = (data = '', code = 0, signal = null) => {
      if (closed) return;
      closed = true; child.stdout.end(data); child.stderr.end(); child.emit('close', code, signal);
    };
    child.kill = () => {
      killed.push(operation);
      if (mode !== 'no-close') setImmediate(() => finish('', null, 'SIGKILL'));
      return true;
    };
    setImmediate(() => {
      if (operation === 'image inspect') finish(EXPERIMENT_IMAGE);
      else if (operation === 'container create') {
        if (mode === 'create-timeout') return;
        if (mode === 'signal-create') {
          signals.emit('SIGINT'); signals.emit('SIGTERM');
          setTimeout(() => finish('a'.repeat(64)), 5);
        } else finish('a'.repeat(64));
      } else if (operation === 'container start') {
        if (['signal-start', 'no-close', 'timeout'].includes(mode)) {
          if (mode !== 'timeout') { signals.emit('SIGINT'); signals.emit('SIGTERM'); }
        } else finish(JSON.stringify({ state: 'passed', verifier_sha256: crypto.createHash('sha256').update(verifier).digest('hex') }));
      } else if (operation === 'container inspect') finish(JSON.stringify({ Running: false, ExitCode: 0, OOMKilled: false }));
      else if (operation === 'container rm') {
        if (mode === 'signal-start') {
          signals.emit('SIGTERM'); signals.emit('SIGINT');
          setTimeout(() => finish('removed'), 5);
        } else finish('', mode === 'cleanup-failure' ? 1 : 0);
      } else if (operation === 'container ls') finish(mode === 'cleanup-failure' ? 'still-present' : '');
      else throw new Error('Unexpected Docker operation');
    });
    return child;
  };
  const report = await runAcceptance({ docker: path.resolve('fake-docker'), output: path.resolve('unused-report'),
    processObject: signals, spawnProcess, commandTimeoutMs: 100, executionTimeoutMs: 20, closeGraceMs: 10,
    writeReport: (output, value) => { written = value; } });
  assert.equal(written, report);
  assert.equal(report.state, mode === 'success' ? 'passed' : 'failed_closed', mode);
  assert.deepEqual(calls.slice(-2), ['container rm', 'container ls']);
  assert.equal(signals.listenerCount('SIGINT'), 0); assert.equal(signals.listenerCount('SIGTERM'), 0);
  assert.equal(report.container_absence_confirmed, mode !== 'cleanup-failure');
  assert.equal(report.all_cli_exits_confirmed, mode !== 'no-close');
  if (mode === 'signal-create') {
    assert.equal(calls.includes('container start'), false);
    assert.deepEqual(killed, [], 'A signal must not interrupt an in-flight container create');
    assert.equal(report.create_completion_confirmed, true);
  }
  if (mode === 'signal-start') {
    assert.deepEqual(killed, ['container start'], 'Repeated cleanup signals must not kill cleanup CLI');
    assert.equal(report.received_signals.length, 4);
  }
  if (mode === 'no-close') assert.equal(report.cli.find(record => record.operation === 'container start').close_confirmed, false);
  if (mode === 'timeout') assert.equal(report.cli.find(record => record.operation === 'container start').stop_reason, 'timeout');
  if (mode === 'create-timeout') {
    assert.equal(report.create_completion_confirmed, false, 'An empty inventory cannot prove a timed-out create was rolled back');
    assert.equal(calls.includes('container start'), false);
  }
}
(async () => {
  for (const mode of ['success', 'signal-create', 'signal-start', 'no-close', 'timeout', 'create-timeout', 'cleanup-failure']) await test(mode);
  console.log('CPU video decoder harness interruption, repeated signals, bounded CLI closure and cleanup failure regressions passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

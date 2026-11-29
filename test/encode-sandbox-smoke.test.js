'use strict';
const assert = require('assert');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { fixture } = require('../scripts/encode-sandbox-smoke');
(async () => {
  for (const mode of ['success', 'timeout', 'late-close', 'spawn-error', 'absent', 'cleanup-unconfirmed', 'cleanup-timeout']) {
    const calls = [];
    let name, killed = false, delayedCloseObserved = false;
    const spawn = (exe, raw) => {
      const args = raw.slice(2); calls.push(args);
      const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => { killed = true; if (['late-close', 'spawn-error'].includes(mode)) setTimeout(() => { delayedCloseObserved = true; child.emit('close', -1); }, 5); return true; };
      setImmediate(() => {
        const end = (bytes, code = 0) => { child.stdout.end(bytes); child.emit('close', code); };
        if (args[0] === 'run') {
          name = args[args.indexOf('--name') + 1];
          assert.match(name, /^relay-encode-fixture-[a-f0-9-]{36}$/);
          if (['timeout', 'late-close'].includes(mode)) return;
          if (mode === 'spawn-error') { child.emit('error', new Error('spawn failed')); return; }
          end('fixture');
        } else if (args[1] === 'rm') {
          if (['late-close', 'spawn-error'].includes(mode)) assert.strictEqual(delayedCloseObserved, true, 'Daemon cleanup must follow confirmed late CLI close');
          assert.deepStrictEqual(args, ['container', 'rm', '--force', name]);
          if (mode === 'cleanup-timeout') return;
          end(['absent', 'cleanup-unconfirmed'].includes(mode) ? '' : name, ['absent', 'cleanup-unconfirmed'].includes(mode) ? 1 : 0);
        } else if (args[1] === 'ls') {
          assert.deepStrictEqual(args, ['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}']);
          end('', mode === 'cleanup-unconfirmed' ? 1 : 0);
        } else throw new Error('Unexpected operation');
      });
      return child;
    };
    const pending = fixture(process.execPath, 'sha256:' + 'a'.repeat(64), { spawn, timeoutMs: 20, cleanupTimeoutMs: 20, stopGraceMs: 20 });
    if (['timeout', 'cleanup-timeout', 'cleanup-unconfirmed'].includes(mode)) await assert.rejects(pending, /cleanup unconfirmed/);
    else if (['spawn-error', 'late-close'].includes(mode)) await assert.rejects(pending, /after confirmed daemon cleanup/);
    else assert.strictEqual((await pending).toString(), 'fixture');
    assert.ok(calls.some(args => args[1] === 'rm'), 'Every outcome must perform daemon removal');
    if (['timeout', 'late-close', 'spawn-error', 'cleanup-timeout'].includes(mode)) assert.strictEqual(killed, true);
  }
  console.log('Smoke fixture timeout/error cleanup and daemon absence checks passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

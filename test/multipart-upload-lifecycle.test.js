'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
const { createMultipartUploadLifecycle } = require('../src/multipart-upload-lifecycle');

function transport() {
  const req = new EventEmitter();
  req.destroy = () => { req.destroyed = true; req.emit('aborted'); };
  const res = new EventEmitter();
  res.destroy = () => { res.destroyed = true; res.emit('close'); };
  return { req, res };
}
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

(async () => {
  const lifecycle = createMultipartUploadLifecycle();
  const { req, res } = transport();
  const entered = deferred();
  const cleanup = deferred();
  let signal;
  const operation = lifecycle.run(req, res, async value => {
    signal = value;
    entered.resolve();
    try { await new Promise(resolve => value.addEventListener('abort', resolve, { once: true })); }
    finally { await cleanup.promise; }
    throw Object.assign(new Error('aborted'), { code: 'UPLOAD_ABORTED' });
  });
  // Attach a handler before shutdown deliberately rejects the operation.
  const rejected = assert.rejects(operation, error => error.code === 'UPLOAD_ABORTED');
  await entered.promise;
  const closing = lifecycle.close();
  assert.equal(closing, lifecycle.close(), 'Shutdown must be idempotent');
  assert.equal(signal.aborted, true);
  assert.equal(req.destroyed, true);
  assert.equal(res.destroyed, true);
  let drained = false;
  closing.then(() => { drained = true; });
  await Promise.resolve();
  assert.equal(drained, false, 'Store must remain open while request cleanup awaits IO');
  const late = transport();
  await assert.rejects(lifecycle.run(late.req, late.res, () => { throw new Error('must not start'); }), error => error.code === 'STORE_CLOSED');
  cleanup.resolve();
  const outcomes = await closing;
  await rejected;
  assert.equal(outcomes[0].status, 'rejected');
  assert.equal(req.listenerCount('aborted'), 0);
  assert.equal(res.listenerCount('close'), 0);

  // close() immediately after registration must cancel before operation starts.
  const early = createMultipartUploadLifecycle();
  const queued = transport();
  let called = false;
  const waiting = early.run(queued.req, queued.res, () => { called = true; });
  const notStarted = assert.rejects(waiting, error => error.code === 'UPLOAD_ABORTED');
  await early.close();
  await notStarted;
  assert.equal(called, false);

  const success = createMultipartUploadLifecycle();
  const normal = transport();
  assert.equal(await success.run(normal.req, normal.res, () => 42), 42);
  assert.equal(normal.req.listenerCount('aborted'), 0);
  assert.deepEqual(await success.close(), []);
  assert.equal(normal.req.destroyed, undefined, 'Settled operations leave the drain set');

  const timeout = createMultipartUploadLifecycle({ timeoutMs: 10 });
  const slow = transport();
  // Keep an active event-loop handle because lifecycle deadlines are unref'd.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await timeout.run(slow.req, slow.res, async value => {
      await new Promise(resolve => value.addEventListener('abort', resolve, { once: true }));
      assert.equal(value.aborted, true);
    });
    assert.equal(slow.req.destroyed, true);
    assert.equal(slow.res.destroyed, true);
  } finally { clearInterval(keepAlive); await timeout.close(); }
  assert.throws(() => createMultipartUploadLifecycle({ timeoutMs: 0 }));
  console.log('multipart upload lifecycle tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });

'use strict';

// Controller-side drain barrier. It does not authenticate, select a store,
// replace shared admission quotas, or close the store on the caller's behalf.
function createMultipartUploadLifecycle({ timeoutMs = 120000 } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) throw new Error('Invalid multipart upload timeout');
  const active = new Set();
  let closing = false;
  let closePromise;

  function run(req, res, operation) {
    if (closing) return Promise.reject(Object.assign(new Error('Multipart uploads closed'), { code: 'STORE_CLOSED' }));
    if (typeof operation !== 'function') return Promise.reject(new TypeError('Upload operation is required'));
    const controller = new AbortController();
    const cancel = () => {
      if (controller.signal.aborted) return;
      controller.abort();
      // Destroying the transport wakes a pending iterator.next(). Closing the
      // response also covers a fully received request still in finalization.
      if (!req.destroyed) req.destroy();
      if (!res.destroyed && !res.writableEnded) res.destroy();
    };
    const onResponseClose = () => { if (!res.writableEnded) cancel(); };
    req.once('aborted', cancel);
    res.once('close', onResponseClose);
    const timer = setTimeout(cancel, timeoutMs);
    timer.unref();
    const record = { cancel, promise: undefined };
    // Registration is synchronous and precedes store initialization or queueing.
    // close() can therefore stop admission and see every accepted operation.
    active.add(record);
    record.promise = Promise.resolve().then(() => {
      if (req.aborted || res.destroyed) cancel();
      if (controller.signal.aborted) throw Object.assign(new Error('Multipart upload disconnected'), { code: 'UPLOAD_ABORTED' });
      return operation(controller.signal);
    }).finally(() => {
      clearTimeout(timer);
      req.off('aborted', cancel);
      res.off('close', onResponseClose);
      active.delete(record);
    });
    return record.promise;
  }

  function close() {
    if (!closePromise) {
      closing = true;
      const pending = [...active];
      // A request operation settles only after its adapter finally/cleanup.
      // Outcomes are returned so callers can retain diagnostics for failed IO.
      closePromise = Promise.allSettled(pending.map(record => record.promise));
      for (const record of pending) record.cancel();
    }
    return closePromise;
  }
  return Object.freeze({ run, close });
}

module.exports = { createMultipartUploadLifecycle };

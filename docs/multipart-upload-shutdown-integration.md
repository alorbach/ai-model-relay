# Multipart controller shutdown integration

`src/multipart-upload-lifecycle.js` exports an optional drain barrier for the existing authenticated upload controller. It is an isolated integration helper; it does not register an endpoint, expose a store, replace pairing checks or enforce a second admission budget.

The controller should instantiate one lifecycle alongside its private store promise:

```js
const { createMultipartUploadLifecycle } = require('./multipart-upload-lifecycle');
const { receiveMultipartUpload, parseMultipartRequest } = require('./multipart-render-upload');
const multipartLifecycle = createMultipartUploadLifecycle({ timeoutMs });
```

After applying the existing canonical-path/query/origin checks, header-only `requirePairing`, credential-fingerprint owner derivation and shared upload admission limit, dispatch the multipart action through the barrier. Registration must happen before the first storage/queueing await:

```js
parseMultipartRequest(req); // Fail cheaply before opening storage.
await multipartLifecycle.run(req, res, async signal => {
  const store = await getStore(); // Existing private closure, shared budget.
  const upload = await receiveMultipartUpload({ req, store, owner, signal });
  send(req, res, 201, { success: true, upload }, origin);
});
```

Keep admission decrement and generic HTTP error handling in the existing outer `finally`/`catch`. Include multipart in the same maximum-concurrent-requests count as chunk upload operations. Use this helper's absolute deadline for multipart rather than adding competing request timers. Existing JSON/chunk routes keep their established lifecycle. Keep actual request authentication independent of CORS preflight and preserve query-token rejection.

The helper registers each operation synchronously. It listens for request `aborted` and premature response `close`; cancellation aborts the signal and destroys request/response transport. Destroying the request wakes a pending async-iterator read, including a silent client stalled in metadata. Destroying the response also ends a request whose body has arrived but whose store finalization is still active. Normal response completion is ignored. Listeners and timer are removed after the callback, including adapter cleanup, settles.

## Required shutdown order

The owning upload controller's existing idempotent `close()` must follow this order:

1. Set its `closing` flag synchronously, so new chunk, JSON and multipart admissions are rejected.
2. Stop/cancel other existing upload operations as required by their current lifecycle.
3. Call and await `multipartLifecycle.close()`. This synchronously stops new lifecycle registrations and aborts every registered request, then waits for every callback and its `receiveMultipartUpload()` cleanup to settle.
4. Inspect rejected outcomes for `IMPORT_ROLLBACK_FAILED` and retain that failure in the owning controller, including failures of requests that settled before shutdown. Complete existing pin/reader release ordering according to the owning controller's contracts.
5. If rollback failed, clear the cleanup timer and reject shutdown readiness with `IMPORT_ROLLBACK_FAILED`, preserving the import hold, reservation and owner lock for operator recovery. Otherwise finish storage initialization, clear the timer and close the existing upload store once.

An outline inside the existing controller closure is:

```js
let closePromise;
function close() {
  if (!closePromise) {
    closing = true;
    closePromise = (async () => {
      const outcomes = await multipartLifecycle.close();
      if (outcomes.some(item => item.status === 'rejected' && item.reason?.code === 'IMPORT_ROLLBACK_FAILED')) {
        importRollbackFailed = true; // Existing sticky controller state.
      }
      // Preserve existing pendingPins/activePins release ordering here.
      if (importRollbackFailed) {
        clearInterval(cleanupTimer);
        throw Object.assign(new Error('Upload rollback failed'), { code: 'IMPORT_ROLLBACK_FAILED' });
      }
      if (storePromise) {
        let store;
        try { store = await storePromise; } catch { return; }
        clearInterval(cleanupTimer);
        await store.close();
      }
    })();
  }
  return closePromise;
}
```

The outline shows where to place the multipart barrier; retain the controller's existing pin and shutdown behavior rather than copying it over that code. The controller's request catch must also set `importRollbackFailed` when it observes the rollback marker, because already settled requests leave the lifecycle active set. The adapter assigns this marker only when `finishImport(..., { rollback: true })` fails; expected abort/transport errors retain their own codes and do not poison shutdown. Further multipart/import admissions must fail closed after a rollback failure. Store initialization failures do not excuse skipping the lifecycle drain. Do not race store closure against lifecycle cleanup using `Promise.all`: removal operations still need an open store, so closing it first can strand reservations. Never include underlying filesystem errors or paths in HTTP responses.

The barrier intentionally does not force-close a store while filesystem IO is pending. The store's finalization scan cannot be forcibly interrupted by AbortSignal; cancellation is observed after the scan returns and the adapter then removes the newly created upload. An outer process-shutdown deadline can still force termination under existing policy, in which case the owner lock/crash-recovery rules apply. Treat such a forced exit separately from a completed clean shutdown.

Run `node test/multipart-upload-lifecycle.test.js` and `node test/multipart-render-upload.test.js`. The lifecycle suite verifies synchronous admission closure, aborting both transports, cancellation before operation startup, listener cleanup, timeout, idempotence and waiting for blocked cleanup before declaring the drain complete. The adapter suite verifies a real socket disconnect removes already committed upload chunks. End-to-end controller tests should additionally call controller close during a live multipart upload and verify the private store lock is released only after request cleanup.

`node test/multipart-controller-rollback-failure.test.js` fault-injects rollback failures through a real server/controller. It verifies successful shutdown for ordinary cancellation, rejected `prepareShutdown()` for both active and previously settled rollback failures, retained reservation/hold/owner lock, blocked subsequent multipart admission and sanitized HTTP errors.

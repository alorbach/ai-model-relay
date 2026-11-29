# Internal queue handles and GPU recovery

`src/job-manager.js` provides an additive `enqueue(meta, runner)` interface for a future asynchronous coordinator. It returns `{ id, promise }` immediately. Existing `run(meta, runner)` callers still receive a Promise. **These are in-process interfaces, not a new external job API**: this change does not add HTTP 202 submissions, persistent scheduling, polling, restart recovery or artifact downloads.

## Handles and owner-bound cancellation

The returned numeric `id` is local to one JobManager instance. It is not a persistent render-job UUID and may be reused after restart. The coordinator must maintain its own mapping and durable job state.

```javascript
const handle = manager.enqueue({
  requestId: persistentJobId,
  origin: authenticatedOrigin,
  ownerHash: derivedOwnerHash,
  resource: 'gpu',
  provider: 'local-encode',
}, (session) => trustedWorker.run(fixedWorkerOptions, session));

// After independently authenticating the cancellation requester:
manager.cancelOwned(handle.id, {
  origin: authenticatedOrigin,
  ownerHash: derivedOwnerHash,
});

const result = await handle.promise;
```

`ownerHash` must be a derived lowercase SHA-256 identity, with a canonical HTTP(S) `origin`; neither is authentication proof by itself. The coordinator must authenticate first and derive them server-side. `cancelOwned()` requires the exact ID/origin/owner binding. The legacy request-ID cancellation path cannot cancel owner-bound jobs, and unscoped `cancel(id)` cannot bypass their owner binding. Duplicate request IDs do not make the new ID-bound operation target a different job.

Queued cancellation resolves without starting the runner. Running cancellation signals its AbortController; the worker must implement process termination. A GPU cancellation does not release its resource slot merely because a grace timer elapsed. Runner closures are removed from the manager after their one invocation, including quarantine; worker code may still retain its own references independently.

## Termination evidence and quarantine

For GPU jobs submitted through `enqueue()`, a settled runner must explicitly return `termination_confirmed: true`. Missing/false evidence, or an exception without positive evidence, produces an active `quarantined` state. The handle Promise resolves with `success: false`, `code: "local_gpu_termination_unconfirmed"`, `quarantined: true` and `termination_confirmed: false`. A misleading successful result without valid termination evidence publishes no artifacts.

Quarantine retains both the GPU reservation and a parallel-job slot. Changing `maxConcurrent` does not bypass the GPU reservation; CPU work may use other available slots. Legacy `run()` preserves the existing settlement contract when evidence is absent, but an explicit `termination_confirmed: false` also quarantines legacy GPU jobs. A legacy caller can opt into strict evidence with `meta.requireTerminationConfirmation: true`.

The coordinator must mark GPU work with trusted `resource: "gpu"` metadata. Known local ASR, image, upscale and encode providers are also classified as potentially using the local GPU. ASR stays conservative when it eventually falls back to CPU because device selection can change after queueing.

## Supervised recovery

Recovery is disabled unless a trusted local coordinator configures `new JobManager({ quarantineReleaseCapability })` with a locally held Symbol. Both recovery methods require that exact Symbol and `terminationConfirmed: true`:

| Method | Permitted state | Effect after independently confirmed worker exit |
| --- | --- | --- |
| `releaseQuarantine(id, { capability, terminationConfirmed })` | Quarantined job | Release the held slot and retain a failed/cancelled history entry |
| `recoverCancelledJob(id, { capability, terminationConfirmed })` | Cancelled GPU job still stuck in `cancelling` because its JS runner never settles | Finish as cancelled, resolve the pending handle and release the slot |

The capability holder must independently establish that every worker stopped. A timeout, AbortSignal, disappeared HTTP client or caller-supplied boolean is not proof. These methods record an operator/coordinator assertion; they do not query the OS or establish process-tree termination themselves. Never expose them as unrestricted HTTP actions. Late runner results after supervised cancellation recovery cannot change the terminal status or publish artifacts.

**The queue and quarantine are memory-only.** A process restart loses them and generates a new numeric-ID namespace. A production coordinator must durably retain unresolved worker/resource state and block startup scheduling until previous workers are proven stopped. The JobManager cannot reconstruct that evidence or provide restart-safe GPU exclusion by itself. The separate persistent job store/file worker are foundations, not an automatically wired recovery system.

Run `node test/job-manager-enqueue.test.js`, also included in `npm test` and `npm run test:release`. It covers owner/ID isolation, immediate/queued cancellation, termination evidence, retained GPU slots, capability checks, supervised recovery of hanging cancellation, discarded late results and released runner references.

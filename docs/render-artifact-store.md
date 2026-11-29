# Private render workspaces and artifacts

`src/render-artifact-store.js` exports `RenderArtifactStore`, a server-side storage foundation. It is **not connected to HTTP download routes, upload staging, persistent jobs, a coordinator, the file encoder or the JobManager**. It does not execute workers, authenticate requests, enforce GPU exclusion or add an external async job API.

The future coordinator must authenticate the caller, derive a stable owner identity (including principal/origin binding where needed), and generate job UUIDs that it never reuses. The library checks the supplied owner/job binding; it cannot authenticate those values itself. Never accept owner identity or filesystem paths directly from request data.

## Root and logical reservations

Opening requires an absolute dedicated `root` and `privateRootConfirmed: true`. That flag attests operator-managed protection of the root **and all its ancestors**. Existing POSIX roots with group/other permissions are rejected. Portable Node mode flags cannot verify or establish private Windows ACLs; operators must provision and check them. Inputs/outputs are stored in plaintext. Use a separate private root, outside web-served/executable content, rather than sharing another store's root.

`reserve()` charges the sum of every declared input size plus maximum output bytes before materialization. Matching reservation retries are checked while the reservation exists; conflicting declarations fail. The entire reservation remains charged until deletion, even if the published output is much smaller.

| Default limit | Value |
| --- | --- |
| Reserved payload across root / per owner / per workspace | 64 GiB / 32 GiB / 32 GiB |
| Workspaces across root / per owner | 64 / 16 |
| Inputs per workspace | 32 |
| Concurrent readers across root / per owner / per workspace | 64 / 16 / 8 |
| Unpublished workspace TTL | 24 hours from reservation |
| Artifact TTL | 24 hours from publication |
| Pending serialized operations | 128 |

These are **logical API reservations, not OS filesystem quotas or free-space checks**. They exclude 80-byte storage headers, metadata, temporary-write/allocation overhead, other programs writing directly into the root and arbitrary subprocess output. Any additional coordinator/encoder working copies need their own budget. This primitive does not by itself secure aggregate disk usage of an executable worker.

## Workspaces, leases and readers

The internal lifecycle is:

1. `reserve({ owner, jobId, inputs: [{ sizeBytes, sha256 }], maxOutputBytes })` returns a generated workspace ID.
2. `writeInput({ id, owner, jobId }, index, stream)` materializes and verifies each declared input. Matching retries are byte/hash verified.
3. `acquireWorker({ id, owner, jobId })` requires all inputs and returns an opaque, nonserializable process-local capability. Inputs become immutable during/after execution.
4. `openInputStream(boundRequest, capability, index)` exposes payload bytes to the trusted coordinator/worker integration. Paths and internal headers are not the public interface.
5. `publishOutput(boundRequest, capability, { stream, sizeBytes?, sha256? })` streams a bounded output, computes/verifies its hash, synchronizes the file and commits publication metadata. A published output is immutable; retries verify identical bytes.
6. `releaseWorker(boundRequest, capability)` releases the worker lease **only after the coordinator independently establishes that the worker and its process tree stopped**. The store does not verify process termination.

`openArtifactStream(boundRequest)` requires an owner-bound, unexpired published artifact. Input and artifact streams share the bounded reader quotas. Consume or destroy every stream, including when a client disconnects; reader leases are released on descriptor closure. Active workers or readers block removal, cleanup and store close. A worker capability cannot be forged through JSON or reconstructed after restart.

Existing workers/readers can finish after TTL. Expired workspaces reject new worker acquisition; expired artifacts reject new downloads. There is no automatic cleanup timer: the coordinator must call `cleanup()` to remove expired entries that have no active leases. `remove()` also requires no worker/readers. Deleting a workspace discards its reservation retry history; permanent idempotency and prevention of reused job IDs belong to the persistent job/coordinator layer.

The stream caller must enforce admission and transport deadlines. A slow input/output stream occupies the serialized mutation queue; TTL is not a stream timeout.

## Crash recovery

One owner holds persistent `.owner-lock`. After interruption, **verify that the old owner and all worker processes stopped before removing that lock**. Never steal it based only on age or PID. A persisted active `worker.json` additionally makes reopening fail closed with `STALE_WORKSPACE`. Only after the same process-stop verification may an operator remove that active marker to recover the workspace. Normal `releaseWorker()` records a released marker; it is not equivalent to deleting an unverified active worker marker.

Recovery validates metadata and stored input/output sizes and hashes, reconciles publication metadata, removes recognized pending writes/deletion tombstones and rejects unexpected/corrupt entries. Validation can read the entire stored payload. There is no automatic process resurrection, lease restoration or execution retry. File synchronization/atomic rename protect against process interruption, but portable Node APIs do not guarantee power-loss durability on every filesystem.

Run `node test/render-artifact-store.test.js`, also included in `npm test` and `npm run test:release`. Integrating this foundation still requires authenticated API/coordinator wiring, persistent lifecycle reconciliation, upload ownership verification, process termination evidence, aggregate workspace budgeting and safe download handling.

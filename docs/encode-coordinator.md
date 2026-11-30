# Encode HTTP coordinator

`src/encode-coordinator-routes.js` is an isolated, dependency-injected coordinator.
It never invokes native FFmpeg and has no host fallback. Import
`createEncodeRoutes` with the shared `jobManager`, pairing `security` and
`requirePairing`, the existing owner-scoped upload capability
`uploads: renderUploads.blenderUploads`, and the shared `storageBudget`.
The shared ledger is mandatory and must be an actual `RenderStorageBudget`
with a configured recovery initializer; admission awaits its successful recovery.
Pass `getStorageSettings: () => relaySettings.settings().blender.storage` so
uploads, Blender, and Encode use the same storage retention configuration.
Absent or out-of-range retention fails admission closed. The accepted range
and increments follow `BLENDER_STORAGE_BOUNDS.retention_ms` (1–720 hours).
`sandbox` and `verifier` may be injected as trusted server dependencies for tests;
the defaults are two independent `createEncodeSandbox(config)` instances.

Configuration is exclusively operator-owned. It requires `enabled: true`, an
absolute `dockerExecutable`, immutable `imageId: 'sha256:…'`, a separate private
`artifactRoot`, `artifactPrivateRootConfirmed: true`, and image-bound evidence:

```js
validationEvidence: {
  image_id: 'sha256:THE_SAME_IMMUTABLE_IMAGE_ID',
  nvenc_encode_verified: true,
  independent_video_verifier_verified: true
}
```

These fields attest a real operator-run test; they do not perform one or prove
current Docker/GPU health. A changed image, missing evidence, absent verifier
configuration, disabled coordinator, or quarantined sandbox fails admission
closed with HTTP 503. Never derive evidence from HTTP input. Establish it using
the actual sandbox smoke on the intended machine/image. Configured execution
does not establish operational GPU availability. The coordinator's availability
reports the composed admission gate; the worker's own `operational: false`
continues to describe that lower-level primitive without a coordinator.

The server connects `routes.handle(req, res, url)` before the old disabled encode
route, includes `routes.initializeStorage()` in shared-ledger recovery, and
awaits `routes.close()` before closing uploads. Use a separate artifact root from
Blender: stores hold exclusive root locks. The route is disabled by default and
requires the explicit operator configuration and image-specific evidence above.

All endpoints require a paired Origin and `X-Alorbach-Bridge-Token`. Owner
identity includes both the canonical Origin and the token hash. Queries,
noncanonical paths, nonempty item request bodies, unknown fields, transfer
encoding, oversized JSON, and token whitespace are rejected. Authentication and
disabled admission checks happen before reading upload/request bodies.

* `POST /v1/relay/jobs/encode`: bounded JSON `{request_id, payload}`; responds 202
  with `job.id`, `status_url`, `cancel_url` and an initially empty artifact list.
* `GET /v1/relay/jobs/encode/:id`: owner-bound job status and artifact metadata.
* `DELETE /v1/relay/jobs/encode/:id`: request cancellation.
* `POST /v1/relay/jobs/encode/:id/cancel`: equivalent empty-body cancellation.
* `POST /v1/relay/jobs/encode/cancel`: legacy path, JSON `{request_id}`.
* `GET /v1/relay/jobs/encode/:id/artifacts/result`: stream the verified MP4.

`payload` is the strict `validateEncodeSettings` schema: `upload_id`, required
`source_mime_type`, optional `preset`, `duration_seconds`, `width`. Source MIME is
a caller claim: the upload capability currently supplies immutable size and bytes,
not stored MIME metadata. The sandbox uses that claim to restrict the demuxer;
the independently decoded output must still satisfy the requested settings.
No source paths, arbitrary codecs, command arguments, URLs, or base64 are accepted.
`request_id` is 1–80 ASCII letters, digits, hyphens or underscores. Retries for
the same owner/request ID and normalized payload reuse one job; changed payloads
return 409. Concurrent preparation is deduplicated before asynchronous upload pin.
Idempotency and job manifests are process-local, retained 24 hours by default;
artifact expiry follows its publication time. Retention is captured at admission;
later changes affect new jobs, preserving existing results and queued snapshots.
There are at most two body readers, four active jobs per owner, 32 active jobs
total, and 4096 retained job records.

Completed uploads are pinned before enqueue; a job shares JobManager's strict
GPU lane with Blender and other local GPU work. Output quota (512 MiB) and a
small immutable control record are reserved when the lane begins, without
duplicating the pinned source on disk. Input remains limited to **256 MiB**;
this implementation does not support uploads above that worker boundary.
Input size is checked again while streaming. Backpressure bounds coordinator
memory; encode output is fed concurrently to the pending artifact write and an
independent CPU-only verifier sandbox. They receive the same byte sequence.
Artifact-store EOF is withheld until the encoder succeeds, both workers confirm
termination, the verifier consumes EOF and reports full content validation, and
the actual byte count matches the encoder receipt. Failure/cancellation cannot
expose a pending artifact. Only the final owner-bound download path is public.

Status and all cancellation forms remain authenticated and accessible after a
storage fault. If an accepted request's 202 response was lost, an identical
owner-bound retry still returns that existing job ID with `replayed: true` and
does not acquire another pin or enqueue work; changed normalized payloads return
409. Only owners with existing records enter this reconciliation path, subject
to the same authentication, strict envelope, body size, reader and time limits.
New work and new artifact downloads fail closed; a completely disabled endpoint
continues returning 503 before reading a request body. Downloads have
a 30-second response idle timeout (`config.downloadIdleTimeoutMs`, operator range
10–120000 ms). Disconnects and idle expiry destroy their storage reader. Shutdown
tracks the complete download operation from before asynchronous reader acquisition,
aborts active responses, and waits for any late-acquired reader to close before
closing storage or reporting an unconfirmed worker/cleanup condition.

If either worker's termination is uncertain, the strict GPU reservation remains
quarantined, the upload stays pinned, and the artifact store retains its active
worker marker. Shutdown rejects instead of reporting clean completion. Every
container launch follows acquiring that persistent marker. Store root ownership
locks and active-worker records reject reopening after interruption; all stores
must therefore recover before any work is admitted. Never remove their locks or
markers until an operator independently establishes that old CLI processes and
containers have stopped. Job IDs/status and GPU quarantine are not reconstructed
after restart, and there is no HTTP recovery/reset endpoint. Locks/markers are
the conservative restart barrier, not a durable job history or automatic recovery.

Run `node test/encode-coordinator-routes.test.js` for isolated HTTP/store tests.
Run `node test/encode-coordinator-lifecycle.test.js` for storage-fault cancellation,
response-idle expiry, and shutdown during a pending artifact-reader acquisition.
For explicitly authorized real Docker/GPU validation, run:

```
node scripts/encode-coordinator-smoke.js ABSOLUTE_DOCKER_PATH sha256:VALIDATED_IMAGE_ID
```

The smoke starts its own loopback HTTP server, temporary upload/artifact stores
and GPU containers. It exercises both NVENC presets, independent video decoding,
idempotency and hash-checked downloads, using a one-second 256×256 H.264/AAC
fixture generated in a CPU-only container. It does not change a running relay.
This establishes small-fixture functionality, not large-file/long-video
compatibility, malicious media resistance, GPU memory isolation, or production
resource acceptance. It preserves storage on unconfirmed shutdown.

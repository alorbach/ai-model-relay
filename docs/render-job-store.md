# Persistent render job metadata

**Historical record.** The prototype and its dedicated tests were removed in 1.1.0. The source and test instructions below describe commit `cf06ce7`. For the current service, see the [GPU job client guide](gpu-jobs-client.md).


`src/render-job-store.js` exports `RenderJobStore`. This is an independent storage foundation, **not connected to HTTP routes, the existing JobManager, uploads, a scheduler, or executable workers**. It persists job identity/status, idempotency bindings and optional strictly bounded encode manifests. It does not persist uploaded bytes or output artifacts, and does not change the existing encode endpoint's synchronous execution semantics.

## Integration contract

The caller must authenticate a stable `principal`, supply an idempotency key, and compute a lowercase SHA-256 digest of a canonical request. The digest must cover every input and option relevant to execution; this module cannot verify how it was computed. Never accept a principal directly from client data.

| Method | Behavior |
| --- | --- |
| `RenderJobStore.open({ root, ...limits })` | Acquire exclusive ownership and recover validated records |
| `create({ principal, idempotencyKey, requestDigest })` | Persist a new queued job, returning `{ created: true, job }`; matching retries return `{ created: false, job }` with the same immutable ID |
| `createEncode({ principal, origin, idempotencyKey, manifest })` | Atomically persist an encode manifest and its derived owner/digest in a v2 record; matching normalized retries return the original ID |
| `get({ principal, id, origin })` | Return the owner's job snapshot; `origin` is mandatory for v2 and optional for v1; a mismatched owner receives `NOT_FOUND` |
| `getEncode({ principal, origin, id })` | Owner-bound snapshot and a copy of the manifest, or `manifest: null` for an expired tombstone |
| `start({ principal, id, origin })` | Atomically change `queued` to `running`; `origin` is mandatory for v2 and optional for v1; competing/repeated starts fail |
| `finish({ principal, id, origin, status, errorCode })` | Change `running` to `done`, `failed` or `cancelled`; `origin` is mandatory for v2 and optional for v1 |
| `cancel({ principal, id, origin })` | Cancel a queued job; `origin` is mandatory for v2 and optional for v1; running jobs must stop before `finish(cancelled)` |
| `cleanup()` | Turn eligible expired jobs into persistent tombstones |
| `listQueuedForRecovery({ capability, limit, afterId })` | Internal, capability-protected pages of unexpired queued encode manifests; does not start jobs |
| `close()` | Release ownership after pending operations finish; refuses running jobs |

The idempotency namespace is `(principal, key)`. Reusing a key with a different request digest throws `IDEMPOTENCY_CONFLICT` with `statusCode: 409`. These are library errors, not an implemented HTTP protocol. IDs, principal hashes, key hashes and request digests cannot be replaced through transitions. Ordinary job snapshots omit identity hashes/digests and contain only status, timestamps, revision, expiry flags and optional fixed errors. Arbitrary exception text, credentials, paths, prompts, commands and logs are not persisted as job errors; unsupported error codes become `execution_failed`.

## Versioned encode manifests

The legacy `create()` API continues to write/read v1 records using a caller-supplied canonical digest. `createEncode()` writes a v2 record with a manifest whose own schema version is 1:

```json
{
  "version": 1,
  "upload": {
    "id": "12345678-1234-4234-8234-123456789abc",
    "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "size_bytes": 123456
  },
  "source_mime_type": "video/mp4",
  "preset": "h264-nvenc",
  "width": 1920,
  "duration_seconds": 600
}
```

Only those fields are accepted. Upload identity must be a lowercase UUIDv4, its SHA-256 must be lowercase hex, and its positive size is bounded by `maxManifestUploadBytes` (default/hard maximum 32 GiB). MIME is MP4, QuickTime or WebM. Omitted preset/width/duration normalize to `h264-nvenc`/1920/600. Presets are `h264-nvenc` or `hevc-nvenc`; width is an even integer from 64 to 3840; duration is a finite positive number up to 600 seconds with at most six decimal places. Output height/pixel/thread restrictions remain the file runner's responsibility. Strings standing in for numbers, unknown properties, paths, URLs and token fields are rejected.

The store derives separate principal/origin hashes and a domain-separated combined owner hash from the authenticated principal and canonical HTTP(S) origin. It stores no raw principal, origin, pairing token or authentication header. `createEncode()` computes its request digest itself over the derived owner and canonical normalized manifest; callers cannot provide a replacement digest. The upload ID/hash/size and encode options are committed atomically with the idempotency binding and cannot be changed by subsequent transitions. Recovery validates the manifest schema, canonical form, owner derivation and digest match.

Every operation on a v2 job (`get`, `getEncode`, `start`, `finish`, `cancel`) requires both matching principal and origin. A mismatched/missing origin returns `NOT_FOUND`. V1 jobs keep their original API. Keys cannot be repurposed between v1 and v2 records. A same-principal retry from another origin does not create another job or reveal its manifest. Owner-authorized manifest reads return fresh copies; TTL tombstones remove the manifest while retaining the key/digest binding permanently.

This manifest is a declaration, not proof that an upload exists, was finalized, still exists, or belongs to the caller. A future coordinator must verify the upload's authenticated principal/origin, finalized status, byte size and whole-file hash before admission and again as needed after restart. The module neither queries the upload store nor executes the manifest.

## Internal recovery listing

Recovery listing is disabled unless the trusted coordinator passes a locally held `Symbol` as `recoveryCapability` when opening the store. `listQueuedForRecovery()` requires that exact Symbol object; a JSON request cannot forge it. This is an internal capability, not an HTTP authentication mechanism or isolation from arbitrary code in the same process. Do not expose an unrestricted recovery-list route.

Pages default to 32 entries and are capped at 64. An optional UUID `afterId` cursor pages through sorted IDs. Results contain only unexpired queued v2 encode jobs, normalized manifest copies and derived owner hashes. Running, terminal, expired and legacy manifest-free jobs are excluded. Owner hashes are matching fingerprints, not authorization credentials or reconstructible raw identities: the future coordinator must resolve/revalidate authentication independently.

The cursor is not a transactional snapshot across calls. Concurrent inserts/transitions may change later pages; rescan from the start when coordinating ongoing work. Listing does not claim/start a job: the coordinator must still perform its authenticated, atomic `start()` before launching anything. Expiry is applied before listing, and restart recovery never turns an interrupted running job back into queued work.

**Commit `start()` before launching work; call `finish()` only after the actual worker has stopped.** This primitive supports at-most-once starts, not exactly-once successful execution: a crash after the start commit but before launch can lose the execution attempt. Authentication, queue admission, input recovery, GPU reservations, process termination and artifact lifecycle require a separate integration.

## Private root and recovery

Use an absolute, dedicated operator-selected root, separate from the upload-store root. The root and its ancestors must not be writable by untrusted users. Directory/file creation requests modes `0700`/`0600`, but operators must provision and verify Windows ACLs themselves; the module does not audit or repair existing permissions. Hashing identity values is not encryption. Keep this directory private and outside web-served/executable content.

One store owns a root through persistent `.owner-lock`. A second owner fails with `STORE_LOCKED`. After a crash, **verify that the previous owner and all its workers have stopped before removing that lock and reopening**. Never infer safety from lock age or PID alone. Normal close refuses jobs still marked running.

Recovery validates bounded metadata, rejects unexpected/corrupt entries and duplicate idempotency identities, and discards recognized pending writes. Committed queued jobs remain queued; v2 encode manifests can identify their declared upload, while legacy jobs contain no such manifest. Neither form contains uploaded bytes, so execution requires separate authenticated input recovery. Interrupted running jobs become `failed` with `interrupted_execution`; they are never automatically requeued. Their original keys/IDs remain reserved.

Records use exclusive temporary files, file synchronization and atomic rename. An ambiguous I/O failure poisons the instance with `STORE_NEEDS_RECOVERY`, preventing further transitions/claims until recovery. If active-state uncertainty prevents closing, stop the owner/workers and use supervised lock recovery. The design protects against process interruption; portable Node filesystem APIs do not promise power-loss durability on every OS/filesystem.

## Expiry, tombstones and quotas

TTL is fixed at creation. Expired queued jobs become cancelled tombstones; expired terminal jobs retain their terminal status in tombstones. Running jobs remain running after TTL, with `ttlElapsed: true`: elapsed retention must not pretend a worker has stopped. Finishing an expired running job makes it eligible for tombstoning.

Tombstones retain the original ID, owner/key binding and request digest **indefinitely**. A matching retry after expiry returns that same expired job and cannot restart it; a different digest still conflicts. No timer purges keys. `get`, matching `create` retries, creation-time cleanup, explicit `cleanup()` and startup recovery apply expiry where relevant.

| Default limit | Value |
| --- | --- |
| Lifetime keys across the root / per principal | 10,000 / 1,000 |
| Active queued/running jobs across the root / per principal | 64 / 8 |
| Pending serialized operations | 128 |
| TTL | 24 hours |
| Principal / key length | At most 512 characters each |
| Record file size accepted during recovery | At most 4 KiB |

Lifetime quotas include tombstones. When exhausted, new keys fail closed rather than evicting old bindings and enabling duplicate execution. Deleting records or resetting the root discards the associated idempotency protection and requires a deliberate operator migration policy. File-count limits are not free-space checks or filesystem quotas.

Run `node test/render-job-store.test.js`, also included in `npm test` and `npm run test:release`. Tests cover legacy/v2 concurrent claims, starts, principal/origin isolation, manifest validation/mutation/tampering, digest conflicts, bounded capability-protected recovery pages, expiry/reopening, lifetime quotas, ambiguous manifest commits and real owner-process interruption before/after start. An optional injected `now()` clock makes expiry tests deterministic; normal operation uses `Date.now()`.

# Render upload storage primitive

`src/render-upload-store.js` exports `RenderUploadStore`, a private on-disk chunk store. `src/render-upload-routes.js` adds an optional resumable HTTP staging API, **disabled by default**. The server's Blender coordinator can pin completed uploads and execute explicit render submissions through the JobManager; upload completion alone does not start execution. This does not change the existing encode endpoint's upload limits.

Direct library callers must authenticate the caller, derive its `principal` and canonical HTTP(S) `origin` on the server, and enforce request/connection limits and stream timeouts before calling the store. The strings accepted by this library are identity bindings, not authentication evidence; never accept the principal directly from an untrusted request. The optional HTTP controller performs these checks using existing origin pairing and a fingerprint of the validated pairing credential. Re-pairing an origin does not grant the new credential access to the previous credential's uploads.

## Optional HTTP staging API

An operator can enable the API programmatically when calling `createServer` or `startServer`:

```js
createServer({
  renderUploads: {
    enabled: true,
    root: 'D:\\private-relay-data\\render-uploads',
    privateRootConfirmed: true,
  },
});
```

`privateRootConfirmed: true` explicitly attests that the root and all ancestors have appropriate private ACLs/permissions. It does not audit or repair Windows ACLs. Existing POSIX roots with group/other permission bits are rejected. There is no HTTP setting that enables this feature, and requests cannot select a storage root.

For `npm run serve` or a packaged Relay launched from the configured environment, operators can opt in with all three variables below (PowerShell example):

```powershell
$env:ALORBACH_RELAY_RENDER_UPLOADS_ENABLED = '1'
$env:ALORBACH_RELAY_RENDER_UPLOADS_ROOT = 'D:\private-relay-data\render-uploads'
$env:ALORBACH_RELAY_RENDER_UPLOADS_PRIVATE_ROOT_CONFIRMED = '1'
npm run serve
```

Only `ENABLED=1` enables uploads; unset, empty or `0` leaves them disabled. `PRIVATE_ROOT_CONFIRMED=1` attests the permissions described above and does not set them. Invalid enabled configuration fails startup rather than selecting a fallback directory. A packaged process inherits the variables of the environment that launches it; fully exit the running tray process before relaunching with changed settings. Explicit programmatic `renderUploads` options take precedence over the environment. `createServer()` alone does not read environment configuration; the normal `startServer()` entry point does.

Optional variables use the prefix `ALORBACH_RELAY_RENDER_UPLOADS_` and positive decimal integers. Defaults remain those documented below. Bounds apply to environment configuration:

| Suffix | Meaning / maximum |
| --- | --- |
| `MAX_FILE_BYTES`, `MAX_PRINCIPAL_BYTES` | Payload quota / 1 TiB each |
| `MAX_TOTAL_BYTES` | Total reserved payload / 4 TiB |
| `MAX_UPLOADS`, `MAX_PRINCIPAL_UPLOADS` | Upload count / 1,024 each |
| `MAX_CHUNKS` | Chunks per upload / 65,536 |
| `TTL_MS` | Fixed retention / 30 days |
| `UPLOAD_TIMEOUT_MS` | Absolute request upload deadline / 600,000 ms |
| `MAX_CONCURRENT_REQUESTS` | Admitted requests / 8 |

Limits combine: a payload must fit every applicable file, principal and total quota. In the HTTP server this also includes the shared upload-plus-Blender-artifact budget, defaulting to 50 GiB and configurable through `blender.storage.max_total_bytes`. Shared retention defaults to 24 hours through `blender.storage.retention_ms`; explicit upload `TTL_MS`/`ttlMs` overrides it for uploads. Shared budget changes apply to new allocations and retention changes to new uploads; existing data and expiry timestamps are preserved. None of these variables can raise the 32-MiB chunk ceiling. See [shared storage settings and recovery](render-storage-budget.md).

Every non-preflight request requires the canonical `Origin` and `X-Alorbach-Bridge-Token` headers. Cookies and query tokens are not accepted. All query parameters, client paths, filenames, unexpected JSON fields and noncanonical upload/chunk identifiers are rejected. Preflights allow only an already paired origin; each actual request still authenticates separately.

| Request | Input / behavior |
| --- | --- |
| `POST /v1/relay/render/uploads` | `application/json`, at most 4 KiB: `{ "total_bytes": 123, "chunk_bytes": 33554432, "sha256": "<whole-file SHA-256>" }`; returns `201` with `upload.id` |
| `PUT /v1/relay/render/uploads/{id}/chunks/{index}` | `application/octet-stream`, exact `Content-Length`, `X-Upload-SHA256` containing lowercase hex; at most 32 MiB; zero-based consecutive chunks |
| `GET /v1/relay/render/uploads/{id}` | Returns progress, `nextChunk`, expiry and completion state |
| `POST /v1/relay/render/uploads/{id}/complete` | Empty body; verifies the whole-file hash and marks staging complete |
| `DELETE /v1/relay/render/uploads/{id}` | Empty body; removes the upload |

Creation requires `Content-Length`; `chunk_bytes` may be omitted to use 32 MiB. Every chunk except the last has the declared chunk size; the last contains the remaining bytes. Successful responses contain `{ "success": true, "upload": ... }`. Status/complete/delete accept a missing `Content-Length` for an empty body. Chunked transfer encoding is rejected. Retries of a committed chunk must supply the same bytes/hash and are revalidated. Status after a lost response determines the next chunk to send.

The controller admits at most two requests at once, starts a 120-second absolute upload deadline before storage initialization/queueing, and streams binary bytes to disk with backpressure. An upload timeout or disconnect aborts the stream; clients may observe a closed connection and should query status before retrying. `maxConcurrentRequests` (1–8) and `uploadTimeoutMs` (1–600000) are operator options. Whole-file finalization may take longer than an upload deadline because it scans the staged dataset after the empty request body has been accepted.

The controller runs TTL cleanup at most once per minute and before creating a new upload. The server's shared-budget coordinator additionally sweeps both registered stores before each new upload or artifact-workspace reservation, so expired bytes in the other store do not block admission until its timer fires. Concurrent admissions share the same sweep; active leases, workers and readers remain protected. File/count/byte/TTL limits from the table below can also be supplied through `renderUploads`. Storage startup failures return a generic `503`; quota/admission failures return `429`; incorrect bindings return `404`. Responses contain no internal paths or raw filesystem errors. `server.closeRenderUploads()` allows callers to await storage shutdown; the server also requests shutdown on its `close` event.

The upload API itself exposes no download or execution endpoint and performs no automatic handoff to the existing encode API. Explicit [Blender job submissions](render-blender-sandbox.md) can reference an upload ID and obtain an internal server lease. Staging completion proves byte integrity, not that uploaded content is safe to execute or decode. Multi-GB payloads are supported by the chunk protocol and declared-size accounting; the upload regression suite exercises a real 13-MiB binary upload and multi-GB reservations. Separate [Blender resource tests](blender-resource-settings.md) document a measured 2-GiB input transfer.

## Trust root and permissions

The operator supplies an absolute, dedicated private `root`. The root and **all its ancestors** must be protected from modification by clients or other untrusted local users. The implementation rejects symbolic links for checked store entries, but this does not establish a security boundary against someone who can replace directories or alter files concurrently.

Directory/file creation requests modes `0700`/`0600`. Operators must provision and verify appropriate filesystem permissions themselves, especially Windows ACLs: Node's POSIX mode flags do not establish a private Windows ACL. Existing ancestor/root permissions are not repaired or audited by this library. Uploaded bytes are stored in plaintext; identity hashes and checksums do not encrypt content. Do not expose this directory through a web server or treat it as an execution directory.

No client filenames, paths or URLs are used. Upload IDs are generated UUIDs, and the library owns metadata, chunk filenames and temporary entries within the trusted root. It does not extract archives or run uploaded code.

## Ownership and crash recovery

Each root supports one owner. `RenderUploadStore.open({ root })` obtains an exclusive persistent `.owner-lock`; a second opener fails with `STORE_LOCKED`. Normal `close()` releases it after pending operations finish and requires all read streams to be closed.

Normal desktop restart/quit uses a two-phase parent/child shutdown. The desktop asks the Bridge to stop listening, abort its HTTP connections and finish closing upload storage. Only after `shutdown-ready` confirms storage closure does the desktop terminate the entire Bridge process tree, including active provider/GPU children. The Bridge stays alive until that tree termination; it does not exit early and orphan workers. Active jobs are terminated, not preserved across desktop restart. If storage cannot close within 30 seconds, the desktop force-terminates the tree and leaves any unreleased owner lock in place. It waits up to another 10 seconds to confirm process exit; an unconfirmed stop fails rather than starting another Bridge. The regression test uses real forked Bridge/worker processes and requires permission to invoke the platform's process-tree terminator.

After a crashed owner, the lock deliberately remains. **First verify that no process still owns or uses the root; only then may an operator remove `.owner-lock` and reopen the store.** Do not steal a lock based only on its timestamp or PID: stale-looking metadata does not prove an owner has stopped.

Opening the store validates metadata and every committed chunk's size/hash, and verifies completed uploads against the whole-file SHA-256. Recovery removes recognized pending writes/deletion tombstones; unexpected entries or corrupt committed data fail closed. Recovery can therefore read the full stored dataset and is not a constant-time operation. Preserve corrupt data for investigation rather than blindly deleting directories to make startup pass.

Writes use file synchronization and atomic rename to protect against process interruption. Portable Node filesystem calls do not guarantee power-loss durability on every OS/filesystem.

## Lifecycle and limits

The caller creates an upload with declared byte count, chunk size and whole-file SHA-256, then supplies consecutive indexed byte streams to `putChunk()`. Every chunk has a declared size/hash; an identical retry is verified, while conflicting retries fail. `finalize()` verifies the complete byte sequence before `openReadStream()` can return it. Status, writes, finalize, read and removal require the same principal/origin binding.

The standalone store's default limits are configurable when opening it. HTTP server integration additionally enforces the shared budget described above:

| Limit | Default |
| --- | --- |
| Payload per upload / per principal | 32 GiB / 32 GiB |
| Reserved payload across the root | 64 GiB |
| Upload count across the root / per principal | 512 / 128 |
| Chunk size | At most 32 MiB |
| Chunks per upload | 65,536 |
| TTL from creation | 24 hours |
| Pending serialized operations | At most 128 |
| Job pins per upload / per principal / across the root | 4 / 16 / 64 |

The full declared payload size is reserved before bytes arrive. Disk usage also includes an 80-byte header per chunk, bounded metadata, temporary-write overhead and filesystem allocation overhead. These budgets are not free-disk-space checks or filesystem quotas. A slow stream holds the serialized mutation queue; callers must impose transport deadlines and bounded admission independently.

TTL is fixed at creation and is not extended by activity or finalization. New operations reject expired uploads. The library itself has **no background cleanup timer**: direct callers must call `cleanup()` to delete expired uploads and release their reservations. The HTTP controller supplies that timer. An already opened read stream can continue past TTL; active readers prevent cleanup/removal until their streams close. Expired uploads still count against budgets until cleanup removes them. Streams must be consumed or destroyed, including when clients disconnect.

## Internal durable job leases

The store additionally supports durable pins. The current Blender coordinator uses these through a server-internal capability; there is no client-facing pin endpoint. The example below describes direct library use with a durable scheduler journal, which the current process-local Blender coordinator does not implement. Neither an upload ID nor a job UUID alone grants permission to release a pin or read an expired upload.

```js
const capability = await store.createJobCapability(); // Generates a job UUID.
const credentials = store.exportJobCapability(capability);
// FIRST durably save credentials in a private server-side job journal.
await store.pin({ id: uploadId, principal, origin }, capability);
// The capability itself serializes only its jobId, never its secret.
const input = await store.openLeaseReadStream({ id: uploadId, principal, origin }, capability);
// Consume or destroy input. Release only when this job no longer needs the input.
await store.releaseLease({ id: uploadId }, capability);
```

Only the bound owner/origin may pin a finalized upload. The same job capability and upload form an idempotent pin: retries keep the original pin, including retries after the original TTL. A new pin requires an upload still within its original TTL. Pinning does not change that TTL. Once pinned, an upload survives cleanup indefinitely until its specific job lease is released; deletion rejects pinned uploads. Other jobs' leases remain intact when one lease is released. Pinned uploads continue consuming all original payload and upload-count quotas, and each pin also consumes per-upload, per-principal and global lease counts. Configure those through the library's `maxLeasesPerUpload`, `maxLeasesPerPrincipal` and `maxLeases` options; they are not exposed by the HTTP controller or its environment configuration.

Normal `status()` and `openReadStream()` still reject an expired upload. `openLeaseReadStream()` requires both its owner/origin binding and a matching opaque server capability and permits reading a pinned upload after expiry. Releasing the last lease makes an expired upload eligible for cleanup; an already opened reader continues to protect it until that stream closes. `releaseLease()` is a server-internal operation authenticated by the capability and requires no client-supplied identity. It is idempotent while the upload exists. A capability for another job cannot release the target job's pin.

Opaque capabilities are scoped to a store instance. After restart, use `await store.restoreJobCapability(credentials)` with credentials from the private durable job journal to obtain a new opaque capability. This also works if a crash occurred after journal persistence but before the initial pin commit. Capability restoration alone never recreates a released pin; reading still requires a live matching pin, and an expired upload cannot acquire a new pin. Store-generated UUIDs are authenticated using a 256-bit private key in `.lease-key`; credentials contain a corresponding secret. The root retains the key, while `leases.json` stores only credential hashes. Never return exported credentials or key material to an HTTP client or log them. Losing the private journal can strand pins; there is deliberately no unauthenticated release or automatic stale-job guessing.

Pin/release updates write and synchronize a temporary lease manifest, then atomically rename it before changing memory or returning success. Pinning, cleanup, deletion and release share the same mutation queue. Recovery validates every manifest, quota, job identity and capability-key binding, preserves pins across elapsed TTL, and discards interrupted temporary writes. A process interruption after commit but before acknowledgement is resolved by retrying the same job capability. A failed release preserves its existing pin. Back up the complete private root including `.lease-key` together with the private job journal; missing key material with existing pins fails closed. The existing filesystem/power-loss limitations apply equally to lease metadata.

A future durable scheduler must decide when a job is durably terminal, persist its credentials **before** pinning, release every input lease explicitly, and reconcile interrupted job transactions. The current process-local Blender coordinator pins queued/running inputs, releases leases on settlement, and coordinates release during graceful shutdown. It supplies no durable job journal, restart-safe job lookup, HTTP pin endpoint or automatic recovery of interrupted jobs; unreconciled leases and owner locks require operator attention.

This primitive supplies storage integrity, ownership and optional HTTP staging. The separate Blender integration supplies sandbox execution, artifact downloads, project-ZIP validation and job cancellation; durable job scheduling and automatic crash reconciliation remain deferred. Its lab validation and limits are documented separately from the storage library tests.

Run `node test/render-upload-store.test.js` and `node test/render-upload-routes.test.js` for regression suites; both are also included in `npm test` and `npm run test:release`.

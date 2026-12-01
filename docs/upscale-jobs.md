# Optional asynchronous video upscale jobs

The separate coordinator uses the isolated research image and does not call the
existing host image upscaler, host Python, FFmpeg, downloads, or a CPU inference
fallback. It is disabled by default. Existing synchronous image upscale requests
keep their existing contract.

The canonical asynchronous route is `POST /v1/relay/jobs/render/upscale`.
`POST /v1/relay/jobs/upscale` selects this video job contract only with
`Prefer: respond-async`. Without that preference the existing synchronous host
image route handles the request. Status, cancellation and downloads always use
the canonical URLs returned by the asynchronous coordinator. The server's CORS
preflight allows the `Prefer` header for paired origins.

Requests require the paired `Origin` and `X-Alorbach-Bridge-Token` headers and a
bounded `application/json` body with `Content-Length` (no chunked JSON). For
example, after uploading and completing a source through the shared render
upload API:

```json
{
  "request_id": "video-upscale-001",
  "payload": {
    "upload_id": "00000000-0000-4000-8000-000000000001",
    "source_mime_type": "video/x-matroska",
    "scale": 2
  }
}
```

Only native scales 2 and 4 are accepted. Optional `model` must match
`model-relay:local-upscale:realesrgan-x2plus` or
`model-relay:local-upscale:realesrgan-x4plus`, respectively. Additional payload
fields, paths, URLs, commands and credentials are rejected. There is no remote
media import in this coordinator.

Admission returns HTTP 202 with `Location`, a job ID, `status_url`, `cancel_url`
and the retention snapshot. Preferred requests also return
`Preference-Applied: respond-async`. A repeated `(paired origin, token,
request_id)` with the same normalized payload returns the same job; a changed
payload returns 409. Status and artifact access are scoped to that same origin
and token. A different owner receives 404. Tokens are never embedded in URLs.

Use `GET status_url` to poll and `DELETE status_url` to request cancellation;
`POST cancel_url` is also supported. A completed manifest exposes one
`video/x-matroska` artifact at `artifacts/result`, including size and SHA-256.
The artifact is unavailable until the GPU producer and the separate CPU decoder
both exit successfully and both container removals are independently confirmed.
Cancellation with uncertain termination produces quarantine, not success.

## Exact media contract

The worker protocol and measured research limitations are documented in
[EXPERIMENT.md](../sandbox/upscale/EXPERIMENT.md). In particular, this contract is
not an arbitrary MP4/WebM upload or general audio transcoding service.

| Property | Bound |
| --- | --- |
| Input | Matroska, 1 through 33,554,432 bytes (32 MiB) |
| Streams | Exactly one H.264 or FFV1 video, zero or one PCM `pcm_s16le` audio, no other streams |
| Source dimensions | Positive even dimensions, each at most 512 |
| Video timeline | At most 1,800 frames, integer millisecond PTS/duration, nonnegative PTS, positive duration, no overlap, end at most 60 seconds |
| Audio | Signed 16-bit little-endian PCM, mono/stereo, positive sample rate at most 48 kHz |
| Packets | At most 4 MiB each; at most 10,000 nonempty audio packets |
| Output | H.264 `yuv420p` in Matroska, at most 134,217,728 bytes (128 MiB) |
| Output dimensions | Exactly scale times source dimensions, at most 2048 by 2048 |

The independent CPU verifier receives the original pinned upload and the exact
pending artifact bytes in its own fresh, networkless container. It decodes both
files, compares every frame's PTS/duration, checks stream count, codec and scaled
dimensions, and compares PCM format, packet count, payload and exact rational
PTS/DTS/duration. Audio is stream copied; unsupported audio, rounding changes,
missing durations or invalid output fail closed. Image quality, color/HDR
preservation and absence of hallucinated visual details are not certified.

## Isolation, lifecycle and activation gates

Both processes use the exact locally available immutable image ID exported as
`EXPERIMENT_IMAGE` by `src/upscale-video-sandbox.js`; tags and pulls are rejected.
The current image includes the explicit `cuda_required` diagnostic added after
the original research build. No image is rebuilt or provisioned on admission.
The GPU container is non-root with a read-only root, no external network, no
user bind mounts, dropped capabilities, no-new-privileges, 2 CPUs, 3 GiB RAM,
64 PIDs and a 512 MiB tmpfs. The verifier has the same resource bounds and uses
`runc` with `NVIDIA_VISIBLE_DEVICES=void`, without GPU passthrough. GPU runtime
driver mounts exist; there is no per-job VRAM quota.

The default absolute per-process create/run/inspect deadline is 240 seconds;
operator configuration may choose a positive integer up to 1,800,000 ms.
Cancellation during container creation waits for the create request to finish
within its own deadline of up to 10 seconds. Afterwards, the worker skips start,
force-removes the named container and independently checks its absence.
Cancellation or timeout during start or inspect terminates the local CLI before
the same cleanup. Cleanup commands have separate bounded waits.
Unconfirmed daemon creation, CLI closure or container absence quarantines the
sandbox. A timed-out create can still reach the daemon after the client exits and
an inventory reports the name absent. The shared JobManager GPU lane, upload
lease and durable artifact worker marker remain held for supervised recovery.
CLI environments exclude inherited proxy/cloud credentials.

The server must supply its shared `RenderStorageBudget`, including the recovery
initializer for **all** upload/artifact roots, shared retention policy, shared
JobManager and upload-pin capability. The upscale artifact root must be separate
and confirmed private. Reservations count against the same ledger before GPU
execution. Upload bytes remain pinned while queued/running, and are reopened
through the same immutable lease for verification after the producer closes its
source reader. Job manifests are process-local; worker markers and pins are
durable. Restart recovery must not erase an uncertain prior worker marker.

`upscaleConfigFromEnv()` reads these administrator-only settings:

| Environment variable | Default / requirement |
| --- | --- |
| `AI_MODEL_RELAY_UPSCALE_SANDBOX_ENABLED` | Off; exact `1` enables configuration |
| `AI_MODEL_RELAY_UPSCALE_DOCKER` | Absolute Docker executable path |
| `AI_MODEL_RELAY_UPSCALE_IMAGE` | Exact supported local image ID |
| `AI_MODEL_RELAY_UPSCALE_TIMEOUT_MS` | 240000 |
| `AI_MODEL_RELAY_UPSCALE_ARTIFACT_ROOT` | Separate private artifact directory |
| `AI_MODEL_RELAY_UPSCALE_ARTIFACT_PRIVATE_ROOT_CONFIRMED` | Exact `1` |
| `AI_MODEL_RELAY_UPSCALE_VALIDATED_IMAGE` | Must equal configured image |
| `AI_MODEL_RELAY_UPSCALE_CUDA_VERIFIED` | Exact `1` after real-image evidence |
| `AI_MODEL_RELAY_UPSCALE_VERIFIER_VERIFIED` | Exact `1` after independent decoder evidence |
| `AI_MODEL_RELAY_UPSCALE_CANCELLATION_VERIFIED` | Exact `1` after cancellation/removal evidence |
| `AI_MODEL_RELAY_UPSCALE_HOSTILE_INPUT_VERIFIED` | Exact `1` after hostile-input/resource-limit evidence |

These operator assertions are available only in the launch environment.
[Build 48 paired video serving](upscale-video-acceptance.md#observed-build-48-paired-video-serving)
was enabled on the protected host after a successful normal-route smoke.
The default installation keeps video serving disabled. Without the configured
assertions and storage dependencies, new admission returns 503. Authenticated idempotent
replays can recover an existing job ID during a backend/storage fault without
admitting new work. No host fallback occurs.

## Verification

The standard Node tests cover routing, owner isolation, idempotency, shared
storage quota, source pins, cancellation, download shutdown/idle timeout,
cleanup races, strict GPU serialization and quarantine with injected workers.
The [historical smoke evidence](upscale-coordinator-smoke-evidence.json) records
x2/x4 with and without non-silent PCM, independent CPU decoding, corrupt-result
rejection and an upload/202/poll/artifact flow on an isolated test server. It applies
only to image
`sha256:cbb9b88f23033f05a8160db466a79841983095bad98468ba4dbab9eabb06a330`
and its four-frame fixtures.

The historical adversarial test used `createServer()` on an ephemeral loopback
port with temporary storage and a 1 GiB storage ledger. Both historical scripts
are disabled because their private JobManagers cannot coordinate with the
running Relay. Any future production acceptance uses the authenticated HTTP
routes on the running instance and its shared JobManager.

[The recorded adversarial evidence](upscale-adversarial-evidence.json) passed on
that same exact image and records these specific observations:

- Real malformed/truncated Matroska and fixtures with MPEG-4 video, FLAC audio,
  or a second video stream failed without artifacts; the source lease was
  released after confirmed process/container cleanup.
- An actual 33,554,433-byte completed upload received 413 before any GPU
  container started. A separate CPU verifier rejected a 134,217,729-byte
  result stream. The GPU producer's own 128 MiB output limit was not saturated.
- A real successful producer's stdout was deliberately replaced in the test
  transport with a prior valid H.264 Matroska result at the wrong scale. The
  independent verifier prevented publication despite producer exit 0.
- HTTP DELETE cancelled a 256-by-256, native x4 job after a CUDA tile progress
  message and a daemon `Running=true` observation. A second GPU job stayed
  queued, its queued cancellation started no worker, and source DELETE returned
  409 while the first job was running. After cancellation, daemon absence,
  local CLI closure, an empty GPU lane/queue and source DELETE 200 were checked.
- Inside the running GPU container, UID was 10001, root filesystem writes failed
  and an external TCP connection failed. Daemon inspect confirmed network none,
  no bind mounts, dropped capabilities, no-new-privileges, 3 GiB RAM/swap bounds,
  2 CPUs, 64 PIDs and the 512 MiB tmpfs configuration. These are configuration
  observations and two concrete isolation probes; resource saturation was not
  tested.
- An incomplete upload reservation spent the configured 1 GiB ledger down to
  1 MiB free. The next upscale failed with `upscale_artifact_quota` before GPU
  creation; deleting the reservation restored the previous ledger charge.
- Final cleanup independently confirmed all 18 owned containers absent, all
  113 Docker CLI children closed, server shutdown and temporary-root removal.

This acceptance exposed and fixed a small-source race: a source reader could
close while its bytes still remained in the Transform buffer. The coordinator
now waits for both source close and complete input consumption before reopening
the pinned source for verification. A delayed-consumer regression covers this
case. The successful report was generated after the correction; the initial
failed attempt does not establish cancellation acceptance.

The finite corpus does not establish general hostile-media safety, acceptance
of every in-bounds file, maximum-resolution/time behavior, color/HDR correctness,
RAM/PID/tmpfs exhaustion handling, CUDA OOM recovery, simultaneous GPU tenants or
hard VRAM isolation. No claims extend to other codecs, images or workload sizes.
Those missing gates remain blocked; these reports do not activate production.

## Sandboxed synchronous image upscale

The separate image adapter preserves the existing synchronous image API and
uses the shared GPU `JobManager` lane. Its execution and route-enforcement gates
are off by default. When the route gate is off, it passes the request through so
the existing host image route remains responsible. When enforced, binary image
requests use the pinned image sandbox and fail closed if the sandbox or its
evidence is unavailable; there is no host fallback. This is not the asynchronous
video contract above.

The sandbox accepts one static PNG, JPEG, or WebP image per request, at most
64 MiB, with at most 24 MiPixels and an 8192-pixel maximum source side. It
accepts the enabled model at its matching native scale and its
`retain_native_x2`/`retain_native_x4` output policy. The crop is expressed in raw
source coordinates; output is RGB8 PNG at exactly the selected scale, with no
downsampling or inherited image metadata. Output is limited to
64 MiPixels, 16384 pixels on either side, and 256 MiB. It uses fp16 and tile 128.
The original sandbox image supports Real-ESRGAN x2plus/x4plus; the separately
gated candidate image also supports the selected DRCT and HAT-S x4 profiles.
Unselected models retain their existing routes.

The image HTTP adapter uses the existing binary `POST /v1/relay/jobs/upscale`
contract and returns the completed result in the HTTP response; it does not
return a 202 job manifest or polling URL. The body is the image bytes. The
existing gateway supplies `X-Alorbach-Request-Id`, `X-Alorbach-Job-Token`,
`X-Alorbach-Request-Hash`, and base64url JSON in `X-Alorbach-Upscale-Payload`.
These two signed-style values are opaque under the existing contract; this
adapter does not add cryptographic verification. Pairing token and canonical
`Origin` authentication remain required. `POST /v1/relay/jobs/upscale/cancel`
accepts the existing request ID, while the response's `artifact_url` can be
downloaded with the same paired owner. The stored PNG is retained for at most
15 minutes, subject to manager retention and a combined 256 MiB artifact cap.

The image coordinator admits at most two concurrent body readers, eight active
jobs, and two active jobs per owner. Its output and source limits are enforced
before publication. Unconfirmed container cleanup quarantines the shared GPU
reservation. The route checks for a foreign GPU quarantine before admission and
does not release or cancel another coordinator's reservation. A successful job
returns HTTP 200 with the existing result envelope and `gateway_completion`;
there is no server-side estimate or print-quality guarantee.

The default-disabled original sandbox gate requires `AI_MODEL_RELAY_IMAGE_UPSCALE_ENFORCE_SANDBOX`
and `AI_MODEL_RELAY_IMAGE_UPSCALE_ENABLED` to equal `1`, the configured and
validated image IDs plus validated worker hash to match their compiled pins, and
all four CUDA, integrity, owner-binding, and cancellation evidence flags described in
[configuration.md](configuration.md). Environment flags do not themselves
prove that a deployment is safe to activate.

For gradual migration, the four individually selected candidate-image models
listed in [configuration.md](configuration.md) also require their own CUDA and
integrity evidence flags, in addition to the shared gates. Each selected model
fails closed if its sandbox cannot be used; unselected models retain their
existing route. A selected candidate model is claimed even when the original
enforcement switch is off. Selecting a model does not itself run a probe or
enable serving.

On 2026-12-01, the running Build48 Relay enabled Real-ESRGAN x2plus/x4plus,
DRCT classical x4 and HAT-S classical x4 for the candidate sandbox. A normal
paired API smoke request passed for each, with verified output and confirmed
termination; video-upscale serving remained operational. SwinIR classical x2,
DRCT classical x2, HAT-S classical x2 and APISR anime x2 remain open for
sandbox migration and retain their existing routes. These small fixtures do not
establish print-sized quality or persistent configuration across restarts.

Recorded evidence is limited to the pinned image and synthetic fixtures. The
image sandbox acceptance passed x2/x4, crops, RGBA conversion, corrupt input,
MIME mismatch, crop and dimension failures, missing CUDA, and cancellation, with
container cleanup confirmation. The isolated HTTP acceptance used an ephemeral
HTTP server and synthetic credentials; it passed PNG/JPEG/WebP at x2/x4,
token-bound artifact retrieval, gateway completion round-trip, and cancellation.
Neither acceptance started the running Relay or changed production settings.
See [sandbox acceptance](upscale-image-acceptance.json) and
[HTTP acceptance](upscale-image-http-acceptance.json). These small fixtures do
not establish print-sized quality, peak resource behavior, GPU-memory
isolation, or production deployment.

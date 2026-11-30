# Image upscale sandbox adapter (wired, disabled by default)

`src/upscale-image-sandbox.js` supplies an isolated **image** counterpart to the
existing host `local-upscale` driver. `src/server.js` constructs its HTTP adapter,
exposes `image_upscale_sandbox` through the paired capabilities route, and routes
binary image requests to it before the legacy image branch. By default, both
`enforceSandbox` and `enabled` are false: the adapter does not claim the request,
so the legacy synchronous image route remains responsible. Environment values
are mapped to operator configuration, but the acceptance evidence below did not
activate the running Relay or change production settings. `connected` remains
false; `operational` is false with the default configuration and becomes true
only when every execution and evidence gate is satisfied.

The manually built image is pinned to
`sha256:a38632ca301d717677eecff746d5b07a026a50857e580831b91552d95d37456d`.
It extends the accepted CUDA/Real-ESRGAN video image
`sha256:cbb9b88f23033f05a8160db466a79841983095bad98468ba4dbab9eabb06a330`
with Pillow 13.0.0. Its CPython 3.11 Linux x86_64 wheel is 7,140,667 bytes with
SHA-256 `a625df9a2a5597fa5e5266e01aefc82604bb85d291e3547981e863560d75da6c`;
the Dockerfile checks both before offline/no-dependency installation.
The parent image supplies the unchanged pinned Real-ESRGAN code and x2/x4 weights.

The exact fixed worker string is SHA-256
`88ab0eef3fb1dfd938ff49d96f26089411a3541ad39dcc0460195ca0f97afa9b`.
The adapter checks this literal pin before it can execute. `python -c` receives
only this repository-controlled string; all request data goes through a bounded
binary stdin frame, with no user data interpolated into code or command arguments.
No host Python, host image decoder, bind mount, image pull or host fallback exists.

## Preserved image contract and gaps

`run(payload, session)` accepts the existing source bytes/MIME, model, scale,
`crop_pixels`, `target_print`, `output_print` and `output_policy` fields. Numeric
strings accepted by the original native contract are normalized before framing.
Unrelated signed metadata is not passed to the worker. Successful results preserve
the existing `response.output`, `response.provenance`, model, `local_unmetered`,
`artifact: { mime_type, bytes }` and `local_job_id` structure. Paths remain private.
The adapter adds sandbox/termination markers and `publication_approved: false`.

| Contract | Current sandbox scope |
| --- | --- |
| Real-ESRGAN x2plus / x4plus | Both exact existing model IDs and native output policies; CUDA only |
| SwinIR, DRCT x2/x4, HAT-S x2/x4, APISR | Unavailable; rejected explicitly, with no host fallback |
| Input formats | Static PNG/JPEG/WebP accepted by Pillow with MIME sniffing and full verify/load |
| Input integrity evidence | Real PNG/RGBA positive cases and corrupt-PNG/MIME-mismatch negative cases; isolated real HTTP PNG/JPEG/WebP x2/x4 positive cases also pass |
| Crop | Raw source coordinates, no EXIF transpose; converted to RGB like the original runner |
| Output | Native scale only, RGB8 PNG, no downsampling or inherited image metadata |
| Precision/tiling | Fixed fp16 / tile128; original host fp32/operator tile settings are not mapped |
| Resource limits | 64 MiB source; 8192 max source side / 24 MiPixels source; 16384 max output side / 64 MiPixels output; 256 MiB PNG |
| Errors/readiness | Explicit sandbox errors; no automatic conversion of the old setup/status/readiness UI |

This is a reviewable adapter and synthetic GPU evidence, not a migration of all
eight existing models or proof of real print-sized quality, peak memory or CUDA
isolation. The synchronous HTTP adapter below supplies shared GPU scheduling and
signed-style image-job handling, and is wired into the server with default-off
gates. Existing provider-registry and setup/readiness UI integration remains
separate work; no production activation or deployment is established here.

## Isolation and integrity

Only Linux/Windows x64 hosts with an absolute operator Docker path and exact image
ID can configure execution. Containers are uid10001, read-only, network-none,
capability-free, no-new-privileges, with 2 CPUs, 3 GiB RAM/no extra swap, 64 PIDs,
a bounded noexec tmpfs and disabled Docker logs. NVIDIA compute/utility injection
is the sole GPU device path. GPU VRAM and the kernel/driver remain shared.

Pillow checks dimensions, format, frame count, decompression warnings, crop bounds,
and complete input decode before CUDA inference. It verifies and fully decodes the
encoded output inside the container. The host independently checks the result
frame, provenance/weight pin, checksum, expected dimensions and complete PNG:
CRC for every chunk, one IHDR, contiguous IDAT, IEND with no trailing data,
RGB8/non-interlaced format, bounded streaming zlib decode, exact decoded byte count
and valid per-row filter bytes. The PNG verifier retains only bounded decode
chunks; it does not create a full decoded host image.

One adapter call runs at a time. Cancellation and timeout kill the CLI and remove
only the generated named container. Success also requires daemon exit state,
non-OOM exit zero, then forced removal and independent exact-name absence. An
unconfirmed CLI/container termination quarantines the adapter and prevents reuse.

## Reproduce synthetic acceptance

Build-only network access is needed for the pinned Pillow wheel. Docker requires
a local tag for a config image ID; verify the base tag immediately before build:

```powershell
docker tag sha256:cbb9b88f23033f05a8160db466a79841983095bad98468ba4dbab9eabb06a330 relay-upscale-image-base:cbb9b88f23033f05a8160db466a79841983095bad98468ba4dbab9eabb06a330
$base = docker image inspect relay-upscale-image-base:cbb9b88f23033f05a8160db466a79841983095bad98468ba4dbab9eabb06a330 --format '{{.Id}}'
if ($LASTEXITCODE -ne 0 -or $base -ne 'sha256:cbb9b88f23033f05a8160db466a79841983095bad98468ba4dbab9eabb06a330') { throw 'Base mismatch' }
docker build --pull=false --platform linux/amd64 -f sandbox/upscale/Dockerfile.image -t relay-upscale-image:20261130 sandbox/upscale
docker image inspect relay-upscale-image:20261130 --format '{{.Id}}'
node test/upscale-image-sandbox.test.js
node scripts/upscale-image-acceptance.js "C:\Program Files\Docker\Docker\resources\bin\docker.exe" docs/upscale-image-acceptance.json
```

A rebuilt image with a different ID is deliberately rejected; review it and update
the literal pin only alongside new acceptance evidence. The acceptance script
requires no other running `relay-` containers before starting. It uses synthetic
24x20 images and only cleans up its own generated names. The recorded run on an
RTX3060 passed x2/x4 native crop, RGBA-to-RGB, corrupt PNG, MIME mismatch, outside
crop, over-limit source dimension, missing CUDA and cancellation, all with
confirmed cleanup. See `upscale-image-acceptance.json`; the small fixtures do not
establish print-sized quality or resource behavior.

## Synchronous HTTP integration adapter (wired, default-off)

`src/upscale-image-routes.js` provides `createUpscaleImageRoutes` and
`imageUpscaleConfigFromEnv`. Server startup uses `options.imageUpscaleSandbox`
when supplied, otherwise it reads `AI_MODEL_RELAY_IMAGE_UPSCALE_*` settings.
With the defaults, `handle()` returns false without reading or modifying the
request. Explicit `enforceSandbox: true` claims the synchronous image
submit/cancel contract: unsupported models, unavailable CUDA, missing evidence
and invalid settings fail closed, so they cannot fall through to host execution.
`enabled: true` is a separate execution gate. Both gates must be operator-owned
and must never come from an HTTP request.

The adapter accepts the existing binary POST to `/v1/relay/jobs/upscale` with
`X-Alorbach-Request-Id`, `X-Alorbach-Job-Token`, `X-Alorbach-Request-Hash` and
base64url JSON `X-Alorbach-Upscale-Payload`. It preserves the response envelope,
`gateway_completion` token/hash/result round-trip and
`/v1/relay/jobs/<request_id>/artifact` URL. The existing contract treats the job
token/request hash as opaque gateway values: neither the old server nor this
adapter adds cryptographic verification of those two fields. Pairing-token and
canonical Origin authentication is still mandatory. If a source checksum is
provided, it must match the exact uploaded bytes. Request IDs are bounded to 256
characters and cannot contain controls. A repeated owner/request ID with identical
payload, source bytes and signed-style header values reuses its existing result;
different values return 409.

The manager uses `enqueue({ type: 'upscale', provider: 'local-upscale',
resource: 'gpu', origin, ownerHash, requestId, model }, runner)`. Its shared GPU
lane therefore orders image jobs against ASR/encode/video/Blender/remotion work.
Queued and active cancellation use the numeric manager ID plus both token hash
and Origin; unconfirmed termination keeps the manager lane quarantined.
`availability().shared_gpu_quarantined` also inspects held quarantined reservations
from every other coordinator. A foreign GPU quarantine makes this adapter
non-operational and rejects new image admission with 503, including quarantine
that occurs during upload (checked again synchronously before enqueue). It does
not cancel/release foreign GPU jobs or stop unrelated CPU/API work.
An adapter-owned uncertain job remains explicitly `quarantined`, with its owner
and manager reservation retained and no completion/expiry timestamp. `close()`
waits for active workers and rejects with `IMAGE_UPSCALE_SHUTDOWN_UNCONFIRMED` if
any owned worker's termination remains unconfirmed. It does not clear the job
records or release their GPU reservations; repeated close calls retain the same
failed shutdown outcome. `availability().quarantined_jobs` reports the held count.

The generic legacy manager artifact getter checks Origin only and stores local
artifacts only up to 64 MiB. This adapter strips image bytes before passing results
back to the manager. It retains its own token-bound PNGs, up to 256 MiB combined,
with 15-minute/manager-retention lifetime. Its download handler must precede the
generic artifact handler. A different valid token for the same Origin cannot
download or cancel another owner's job. At most two uploads, eight active jobs
and two active jobs per owner can be admitted; retained job metadata is bounded.
No adapter field exposes request source bytes or private filesystem paths.

The server constructs the adapter from the operator configuration, checks its
handler after the video coordinator, publishes its availability in capabilities,
and closes it during shutdown. Binary image POSTs to the shared `/jobs/upscale`
path skip the video coordinator and reach the image handler; when its enforcement
gate is off, they continue to the legacy image branch. JSON `Prefer:
respond-async` requests stay with the video coordinator. This wiring is present
in source; no deployed or active production instance is established by the
isolated acceptances.

**Routing security invariant:** the existing `upscaleRoutes.handle()` must own
JSON `Prefer: respond-async` requests. Under the enforced image gate, binary
PNG/JPEG/WebP requests must bypass that video coordinator and reach the image
adapter even when a legacy client also sends `Prefer: respond-async`. The image
adapter returns false for non-image requests with that preference. The image HTTP
test covers both JSON predecessor ownership and all three image MIME types with
the preference. Browser preflights authenticate
the canonical paired Origin without requiring the bridge token, and advertise
GET/POST/OPTIONS plus the signed-style request headers; artifact GETs still require
the real token.

Environment configuration is isolated under `AI_MODEL_RELAY_IMAGE_UPSCALE_*`:
`ENFORCE_SANDBOX`, `ENABLED`, `DOCKER`, `IMAGE`, `VALIDATED_IMAGE`,
`VALIDATED_WORKER`, `CUDA_VERIFIED`, `INTEGRITY_VERIFIED`, `OWNER_VERIFIED` and
`CANCELLATION_VERIFIED`. Every boolean requires exactly `1`. Evidence must name the
exact compiled image/worker pins and all four verification flags. Server wiring
does not make the route operational by itself, nor does it alter host model setup
or prove sandbox-compatible model readiness. Crash recovery and orphan-container
startup recovery remain an operator concern; do not enable a new process while
prior workers have unconfirmed termination.

```powershell
node test/upscale-image-routes.test.js
node scripts/upscale-image-http-acceptance.js "C:\Program Files\Docker\Docker\resources\bin\docker.exe" docs/upscale-image-http-acceptance.json
```

`upscale-image-http-acceptance.json` records seven passing cases through an
isolated actual HTTP server, actual Docker workers and actual RTX3060 CUDA:
PNG/JPEG/WebP each at x2/x4 with expected crop dimensions, checksum-matched binary
download, gateway completion round-trip and rejection of another valid token;
plus active cancellation with confirmed removal and no artifact. It uses
synthetic credentials/fixtures and does not run the existing Relay server or its
production pairing store. Unit HTTP tests separately cover auth, unsupported
models, shared GPU ordering, simultaneous CPU progress, queued/active cancellation,
foreign owner rejection, replay/conflict and default/enforced gates.

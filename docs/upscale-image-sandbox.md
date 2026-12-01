# Image upscale sandbox adapter (wired, disabled by default)

`src/upscale-image-sandbox.js` supplies an isolated **image** counterpart to the
existing host `local-upscale` driver. `src/server.js` constructs its HTTP adapter,
exposes `image_upscale_sandbox` through the paired capabilities route, and routes
binary image requests to it before the legacy image branch. By default, both
`enforceSandbox` and `enabled` are false: the adapter does not claim the request,
so the legacy synchronous image route remains responsible. The serving adapter
reads operator configuration from the environment. `connected` remains false.
`operational` is false with the default configuration and becomes true only
when every execution and evidence gate is satisfied.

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

The image adapter uses the original Real-ESRGAN worker, whose exact image and
worker pair matches both checked-in CUDA acceptance reports. The multi-model
candidate uses its own worker and acceptance path.

## Multi-model candidate build

`src/upscale-image-models.js` enumerates all eight existing image IDs without
consulting host installation records. Seven have fixed checkpoint hashes. DRCT
classical x2 remains blocked with `operator_weight_required`: no canonical
checkpoint hash is available in the existing installation manifest, and a
request cannot supply one. The original two Real-ESRGAN models remain the only
profiles allowed by the compiled runtime image gate. Every other model returns
`local_upscale_sandbox_model_unavailable` for direct sandbox calls before
spawning work. HTTP requests for these explicitly unmigrated profiles retain
the existing host route, including when the global sandbox gate is enabled;
their original bytes are not consumed by this adapter. Unknown model IDs remain
rejected. Once a profile is marked migrated, missing evidence, unavailable
execution, missing consent or a sandbox error can never send it to the host.

APISR migration additionally requires a saved explicit acknowledgement of its
academic/experimental GPL-3 restriction. Successful APISR Setup with
`accept_restricted: true` saves a model-specific, versioned acknowledgement and
timestamp in that model's record. Legacy installations receive no inferred
acknowledgement. Merely setting `academic_only`, providing a request flag or
installing a different model cannot grant consent. Future migrated APISR HTTP
admission checks the saved record before upload and again before queue admission;
the sandbox driver independently checks it before execution. An old restrictions
version, wrong model, missing/invalid timestamp or absent explicit acceptance
fails closed. No APISR acknowledgement or production setting was created by this
implementation.

`sandbox/upscale/Dockerfile.image-models` builds a separate candidate from the
reviewed image above, adding SwinIR x2, DRCT x4, HAT-S x2/x4 and APISR x2 sources
and checkpoints. `image-model-artifacts.json` pins every downloaded source,
original license, wheel and checkpoint by URL, byte count and SHA-256. The DRCT
source is `drct/archs/DRCT_arch.py` with its upstream case preserved. Acquisition
occurs only at build time; runtime has no network or host mount. The public
route continues to require the Real-ESRGAN image and worker pins.

The completed GPU-free candidate build produced
`sha256:6fce9fe891af75b93a5db4eef8cb92f23901b0fd7814ed5abdb5b7b8d489b073`.
All five added profiles passed strict CPU checkpoint loading against their exact
architectures and the image inherits the two Real-ESRGAN checkpoints. The
multi-model worker SHA-256 is
`0f3bac470524c3fd8222f7aa12f31430d63f606d34f509c575256228fc30c1c2`.
The build evidence records CPU compatibility and the exact candidate pair. [Build evidence](upscale-image-model-build-evidence.json)

`image-model-runner.py` contains direct strict-state-dictionary adapters for the
five added profiles. It verifies the fixed checkpoint before `weights_only`
loading and runs CUDA fp16 inference on bounded 128-pixel tiles with a 16-pixel
context border and window padding. Tile results move to CPU RAM before assembly rather
than retaining the complete enlarged tensor on the GPU. Model outputs must be
finite and exactly native scale. APISR retains its academic-only restriction.
Full-image quality, tile seams, padding equivalence and peak VRAM use require
separate evidence.

Architecture imports are checked during build. A separate CPU-only strict
checkpoint/architecture check writes `/opt/provision/image-model-cpu-evidence.json`
inside the image; it performs no inference and initializes no CUDA. An
incompatible checkpoint is recorded as unavailable, never accepted by a relaxed
state-dictionary load. CPU compatibility alone cannot authorize execution.

To reproduce the candidate build without GPU access:

```powershell
docker image tag sha256:a38632ca301d717677eecff746d5b07a026a50857e580831b91552d95d37456d relay-upscale-image-reviewed:a38632ca301d717677eecff746d5b07a026a50857e580831b91552d95d37456d
$base = docker image inspect relay-upscale-image-reviewed:a38632ca301d717677eecff746d5b07a026a50857e580831b91552d95d37456d --format '{{.Id}}'
if ($LASTEXITCODE -ne 0 -or $base -ne 'sha256:a38632ca301d717677eecff746d5b07a026a50857e580831b91552d95d37456d') { throw 'Base mismatch' }
docker build --pull=false --platform linux/amd64 -f sandbox/upscale/Dockerfile.image-models -t relay-upscale-image-models:candidate-20261130 sandbox/upscale
```

Setting `AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_GPU_PROBE_ONCE=1` requests the
local startup probe. The tray consumes the request when it creates the Bridge
child. Set the absolute `AI_MODEL_RELAY_IMAGE_UPSCALE_DOCKER` path to the local
Docker CLI. If the Relay GPU lane already has pending work or the scheduler is
full at startup, the probe skips the attempt.

The probe reserves the shared Relay GPU lane to test each provisioned model
with a fixed synthetic fixture. It checks the exact candidate image on the
fixed local Docker endpoint. Before each worker run it checks for existing
Relay containers and requires a single NVIDIA GPU with at most 25% reported
utilization and at least 6144 MiB free VRAM. A listed compute process blocks
admission on Linux and on Windows outside a verified WDDM driver model.
WDDM can report desktop and system graphics contexts in that list.
Unavailable or malformed telemetry still blocks admission.
The receipt records `gpu_scope: relay_queue_shared_gpu`,
`host_exclusivity: unverified` and `gpu_priority: unverified`. The queue
serializes Relay GPU jobs in the same process. Other applications or
containers can begin GPU work after the checks.
The fixture crops a generated RGB PNG across horizontal and vertical tile
boundaries.

The local [combined media startup probe](asr-legacy-sandbox.md#local-cuda-startup-probe)
can run these image fixtures after the six fixed ASR probes in one Relay
startup. The local receipt records model outcomes and marks the remainder
`not_run` when preflight or cleanup stops the probe. Operator containers
use a two-CPU cap and Docker CPU shares 128.
Per-model results record CUDA success, output integrity, checkpoint SHA-256 and
confirmed termination. APISR requires its saved restrictions acknowledgement.
When a model fails, its local receipt records a fixed `failure_reason` for a
worker failure, a provenance mismatch or artifact verification failure. When
available it also records an allowlisted `sandbox_code`. Worker messages,
unverified provenance values and image bytes stay out of failure receipts.
DRCT ×2 still requires a reviewed checkpoint and an updated build. The upstream
discussion currently offers a separately trained third-party model. [DRCT upstream issue #33](https://github.com/ming053l/DRCT/issues/33)

The probe produces evidence for review and grants no serving approval. Candidate
promotion still requires reviewed CUDA, HTTP owner binding and cancellation
evidence for the exact image and worker that would serve each model. The probe
has no public submission route or user-supplied fixture. A failed cleanup holds
the reservation in quarantine.

## Pairing-scoped candidate HTTP acceptance

The operator can start a local Relay process with
`AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E=1`,
`AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E_ORIGIN` set to the canonical Origin
of a test pairing, and `AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E_TOKEN_SHA256`
set to the lowercase SHA-256 of that pairing's bridge token. Set
`AI_MODEL_RELAY_IMAGE_UPSCALE_DOCKER` to the absolute path of the local Docker CLI.
The Relay reads these values at startup. The supplied Origin and the token
presented in `X-Alorbach-Bridge-Token` must match both the configured identity
and the live pairing. Pairing rotation or revocation blocks further access
under the original startup configuration.

| Method | Operator test path | Request |
| --- | --- | --- |
| `POST` | `/v1/relay/operator-test/image-upscale` | Existing signed-style binary image request with an explicit model ID |
| `POST` | `/v1/relay/operator-test/image-upscale/cancel` | JSON `request_id` for a test job owned by the pairing |
| `GET` | `/v1/relay/operator-test/image-upscale/<request_id>/artifact` | PNG from the `artifact_url` returned by a successful test job |

The pairing-scoped test route accepts the four previously exercised profiles
`realesrgan-x2plus`, `realesrgan-x4plus`, `drct-classical-x4` and
`hat-s-classical-x4`, plus the unapproved `swinir-classical-x2`,
`hat-s-classical-x2` and `apisr-anime-x2` diagnostic profiles, with the
`model-relay:local-upscale:` prefix. The test route checks the fixed candidate
image, worker and model checkpoint pins and applies the operator GPU preflight
inside the shared GPU queue. It rejects every other model before reading source
bytes. The dedicated path owns all of its requests, including errors, and keeps
its artifacts and cancellation separate from legacy job routes. Successful
test responses include `operator_test: true`, the image and worker pins and
`publication_approved: false`. Serving approval requires validation evidence
for the separate serving runtime.

The earlier tile-boundary startup attempt for SwinIR x2 and HAT-S x2 failed
with confirmed cleanup; its receipt did not record the cause. The CPU build
verified both checkpoint hashes and strict architecture loading, but not CUDA
inference. For a future targeted operator test, a worker failure may report
`operator_failure_class` as a fixed exception category. It may also be absent;
no raw worker messages or paths are returned. The category alone does not prove
a root cause, and none of these three profiles is enabled for public sandbox
migration by this diagnostic change.

APISR retains the academic/experimental GPL-3 restriction and its existing
model notice. The pairing-scoped test additionally requires either the existing
saved, versioned acknowledgement or an explicit test-only operator setting
`AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E_APISR_TEST_ACCEPTED=1`, used only
after the user has authorized that test. The test-only setting exists in memory
for this operator process; it does not save an acknowledgement or authorize
public serving. Without either acknowledgement, APISR is rejected before the
Docker or GPU preflight. The already reviewed shared GPU queue and model/image
pins remain unchanged.

On 2026-12-01, a paired Build50 operator test ran these three profiles in
sequence through the shared GPU queue using a synthetic tile-boundary fixture.
APISR x2 passed with verified output integrity; SwinIR x2 and HAT-S x2 failed.
The recorded responses did not include a failure class or recognized code, so
their cause remains unknown. All three worker terminations were confirmed. The
test-only APISR acceptance did not enable public serving or save consent. The
Relay returned to normal operation with video and both Whisper gates enabled.

### Build44 supervised run on 2026-12-01

All four profiles completed CUDA jobs through the installed Relay's loopback
operator HTTP route using the candidate image, worker and checkpoint pins above.
Each job used the same synthetic 24 × 20 RGB PNG and a 17 × 14 crop. The source
was 932 bytes with SHA-256
`7416003a9713d2e17575c48d599a1d9ac8ff6714953cd8da796a937cdc7efc04`.

| Profile | Native output | Download size |
| --- | --- | ---: |
| Real-ESRGAN x2plus | 34 × 28 px | 2,337 bytes |
| Real-ESRGAN x4plus | 68 × 56 px | 7,431 bytes |
| DRCT classical x4 | 68 × 56 px | 7,190 bytes |
| HAT-S classical x4 | 68 × 56 px | 7,492 bytes |

For each job, the acceptance client matched the completed queue entry and the
gateway completion values, then verified the downloaded PNG's RGB8 format,
dimensions, length and SHA-256. The owner download returned HTTP 200. A request
with an incorrect bridge token returned 403, and the public artifact route
returned 404. The protected session record reported `passed`, confirmed
termination on all four image jobs and marked the session `safe_to_stop` after
the supervisor's post-run checks. The record carries `serving_evidence: false`.
The hardware run covers successful completion and cleanup at these fixture
dimensions. [Acceptance client](../scripts/build44-upscale-acceptance.js)

### Cancellation at the synchronized CUDA forward barrier

For a separate supervised run, add
`AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E_CANCELLATION=1` to the pairing-scoped
startup configuration. The mode accepts only the SHA-256-pinned synthetic
1024 × 1024 RGB PNG with a full-image crop and Real-ESRGAN x4plus. It uses the
same candidate Docker image and a distinct inline Python worker pinned to
SHA-256 `437b02a10ee33b8dfab910bfc3ca46d4dce88eaf2cf2e3fe75641c89db955ff3`.
The host supplies the exact worker source to `python -c` inside the existing
immutable Docker image. This pin is specific to the cancellation test.

A forward hook emits a fixed marker after the first real model forward returns
a CUDA tensor and `torch.cuda.synchronize` completes. The hook then holds the
worker inside its first forward until external termination. The host bounds
the worker lifetime. The owner can observe this barrier through
`GET /v1/relay/operator-test/image-upscale/<request_id>/status` and request its
cancellation with `require_cuda_forward_barrier: true`. The handler requires
a running queue entry and the barrier marker. An inference-end marker, worker
output or process exit invalidates that observation. The acceptance client
checks a matching cancellation and `attach_cli_signal_request_accepted`, which
records Node's successful request to signal the local `docker start --attach`
CLI process. The relay separately confirms CLI exit, requests forced removal
of the named container and verifies its absence by exact name. The client also
checks artifact absence. This test measures cancellation at an intentional
pause after a synchronized CUDA forward. Physical CUDA kernel activity at the
instant of cancellation remains unmeasured.

Launch [the acceptance client](../scripts/upscale-image-cancellation-acceptance.js)
under a local supervisor. Supply one newline-terminated JSON object containing
`port`, `origin` and `bridgeToken` on a private stdin pipe and keep the pipe open
until the client exits. The client sends only the fixed fixture. It checks wrong
token and Origin combinations on submit, progress, cancel and artifact routes,
and checks that the public cancel and artifact routes cannot access the scoped
job. A lost control pipe or a missed marker triggers ordinary cleanup of the
client's request and an incomplete result. The sanitized result records cleanup
separately and carries `serving_evidence: false`.

#### Build45 supervised cancellation on 2026-12-01

The Build45 operator session passed the fixed Real-ESRGAN x4plus cancellation
case between 03:44:32 and 03:44:56 UTC. The owner observed the instrumented
worker in `paused_after_first_cuda_forward`. The barrier-qualified cancel
returned HTTP 200. The original submission returned HTTP 409, and the status
route and matching shared JobManager entry recorded `cancelled`. The receipt
confirmed that the attach CLI signal request was accepted and that worker
termination was confirmed. The owner's artifact lookup returned HTTP 404.

An incorrect token or Origin returned HTTP 403 on submission, status,
cancellation and artifact requests. The public cancellation and artifact
routes both returned HTTP 404. The protected session linked the image and video
reports by SHA-256 and recorded `safe_to_stop: true` and
`serving_evidence: false`. [Protected session client](../scripts/build45-upscale-failure-acceptance.js)

The CPU-only integration test also exercises marker parsing, owner checks,
queued and active cancellation and cleanup with simulated Docker output through
the Relay HTTP handler and JobManager.

```powershell
node test/upscale-image-operator-e2e-routes.test.js
```

## Preserved image contract and gaps

`run(payload, session)` accepts the existing source bytes/MIME, model, scale,
`crop_pixels`, `target_print`, `output_print` and `output_policy` fields. Numeric
strings accepted by the original native contract are normalized before framing.
Unrelated signed metadata is not passed to the worker. Successful results preserve
the existing `response.output`, `response.provenance`, model, `local_unmetered`,
`artifact: { mime_type, bytes }` and `local_job_id` structure. Paths remain private.
The adapter adds sandbox/termination markers and `publication_approved: false`.

| Contract | Serving sandbox scope |
| --- | --- |
| Real-ESRGAN x2plus / x4plus | Both exact existing model IDs and native output policies; CUDA only |
| SwinIR, DRCT x2/x4, HAT-S x2/x4, APISR | Unmigrated: direct sandbox execution is blocked; HTTP retains the existing host route |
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
submit/cancel contract for migrated profiles: unknown models, unavailable CUDA,
missing evidence and invalid settings fail closed. Known unmigrated profiles
retain legacy submission, artifacts and cancellation. For migrated profiles,
there is no error path back to host execution.
`enabled: true` is a separate execution gate. Both gates must be operator-owned
and must never come from an HTTP request.

Capabilities describe this transition explicitly: the compatibility field
`host_fallback: false` is scoped by
`host_fallback_scope: "after_sandbox_admission"`, and the explicit
`host_fallback_after_sandbox_admission: false` states the same invariant.
`transition_host_for_unmigrated_models: true` and the exact `unmigrated_models`
ID list disclose the retained host path. These fields do not claim that all
image execution is isolated during the transition. The actual-server integration
test covers an enforced request for unmigrated SwinIR reaching the legacy
backend with unchanged source bytes and crop metadata, its legacy artifact,
and cancellation of an active legacy request, without starting the sandbox.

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
in source; the isolated acceptances alone did not establish a deployed instance.

## Build48 paired serving

On 2026-12-01, the running Build48 Relay enabled the candidate sandbox gates
for Real-ESRGAN x2plus and x4plus, DRCT classical x4, and HAT-S classical x4.
One synthetic request per model passed through the normal paired image API and
the shared GPU queue. Each returned a verified PNG and confirmed worker
termination. The existing video-upscale serving capability remained operational.
The queue, five stores, pairings and original upload witness were checked after
the run; the protected session fence was closed after supervised verification.

At the Build48 checkpoint, SwinIR classical x2, DRCT classical x2, HAT-S
classical x2 and APISR anime x2 still used their existing routes.
This result concerns the running instance and small synthetic fixtures; it does
not establish automatic configuration after an unrelated restart, print-sized
quality or GPU-memory isolation.

## Build54 APISR paired serving

On 2026-12-01, the operator explicitly accepted APISR's academic and experimental
use restrictions under GPL-3.0-only. The Relay stored the versioned
acknowledgement in its local upscale settings. A restart of the existing Build54
package activated the APISR anime x2 candidate sandbox. A synthetic request
through the normal paired image API returned HTTP 200 with a verified 34 × 28
PNG. The worker termination was confirmed and the shared GPU queue returned to
idle. The four existing image sandbox gates, video upscale, both Whisper models
and Qwen ASR remained operational.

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

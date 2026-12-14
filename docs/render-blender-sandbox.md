# Blender Cycles sandbox service

`src/render-blender-sandbox.js` runs scene Python and `.blend` files only inside Docker. `src/render-blender-routes.js` connects it to the existing JobManager GPU lane used by local-upscale/image/ASR. HTTP execution is disabled by default and requires fixed local operator configuration. Docker RAM/CPU limits do not provide a verified GPU VRAM quota. Python can replace render handlers, render settings and device preferences, so dimensions/samples are not a GPU security boundary. The operator explicitly accepts this shared-GPU resource risk when allowing Python. Unconfirmed container removal quarantines both the runner and its JobManager GPU reservation. No host execution fallback exists.

## Optional OptiX for uploaded scenes

Check `GET /v1/relay/render/capabilities` for `blender_sandbox.optix === "operator_verified"`. Set `"backend":"optix"` in the upload job payload with a new request ID. Status includes `job.requested_backend` and reports `job.worker_backend` for completed or accepted partial output. This identifies the configured worker only. Uploaded Python controls its own output, so the field cannot certify which device produced the pixels. Inline scripts still require CUDA. Unavailable OptiX returns HTTP 503 with `blender_optix_unavailable`. There is no automatic CUDA fallback. A running job keeps its original backend.

Build a separate local candidate with [build.ps1](../sandbox/blender/optix/build.ps1) using the pinned CUDA base, verified NVIDIA archive (`-ArchivePath`) and private staging directory (`-BuildParent`). Verify a real GPU render on the target machine before setting `AI_MODEL_RELAY_BLENDER_OPTIX_IMAGE` to its immutable sha256 image ID and `AI_MODEL_RELAY_BLENDER_OPTIX_VERIFIED=1` at startup. Clear verification after driver or image changes until retested. The capability is an operator assertion. The worker's device marker is diagnostic and cannot attest to arbitrary Python code. The same sandbox and GPU queue apply. [OptiX on WSL](https://forums.developer.nvidia.com/t/running-optix-on-wsl-2026-version/382414) remains experimental.

WIN11AL, RTX 3060, driver 617.14, Fast, same 1920x1080 frame at 64 samples, render time only: CUDA 19.832 s, OptiX 16.939 s. Mean absolute RGB difference 0.476/255 across the decoded PNGs. This single frame does not predict animation throughput or guarantee pixel identity.

## Operator configuration and HTTP API

Set these in the **Relay server process environment** before starting a separately configured instance. The current running Relay is not changed by editing the repository:

```powershell
$env:AI_MODEL_RELAY_BLENDER_SANDBOX_ENABLED = '1'
$env:AI_MODEL_RELAY_BLENDER_ALLOW_PYTHON = '1'
$env:AI_MODEL_RELAY_BLENDER_DOCKER = 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'
$env:AI_MODEL_RELAY_BLENDER_IMAGE = '<immutable local sha256 image ID>'
$env:AI_MODEL_RELAY_BLENDER_TIMEOUT_MS = '60000'
```

Only a paired caller with canonical `Origin` and header `X-Alorbach-Bridge-Token` may use this service. Query parameters/tokens, alternate auth mechanisms, paths, URLs, Docker options and unknown fields are rejected. Re-pairing changes ownership: old jobs and PNGs cannot be inherited with a new token.

`POST /v1/relay/jobs/render/blender`, `Content-Type: application/json`, exact `Content-Length`, no chunked transfer:

```json
{"request_id":"scene-001","payload":{"script":"import bpy\n# construct a scene here\n","backend":"cuda","frames":1,"size":256,"samples":8}}
```

Returns HTTP **202** with `job.id`, `job.status_url`, `job.cancel_url`. `GET status_url` returns state and artifact URLs; `POST cancel_url` or `DELETE status_url` with an empty body requests cancellation. All these requests require the same origin and pairing credential. Submission also appears in the existing live JobManager queue. The ordinary status page may show job metadata for its origin, but scene source and generated PNGs are never added to its diagnostic/artifact store.

Streaming jobs report `progress.frames_rendered`, `progress.total_frames` and `progress.percent`. PNG ZIP counts validated ZIP entries. Direct MP4 and combined output count frames reported by the Blender worker, starting at zero when rendering begins. Older images without worker telemetry still support PNG ZIP counts and report `null` for the MP4 and combined count and percentage until success. Progress can reach 100% before encoding or artifact validation finishes. Use `status` and `artifacts` to determine when a download is ready.

When worker telemetry is available, `render_stats.started_at` and `render_stats.ended_at` are UTC timestamps anchored at the Relay's receipt of the render start event. `elapsed_seconds` measures the time from the first render call through the latest reported frame, including time between those calls. `seconds_per_frame` averages the Blender render calls, including writing each PNG. `ended_at` is `null` until all frames are reported and `seconds_per_frame` is `null` before the first completed frame. Operator Python can affect these advisory values. Artifact validation uses the separate output stream.

The same owner + `request_id` + normalized payload returns the same job (202, `replayed: true`) for its retained lifetime, including concurrent retries. A changed payload returns 409. A retry during upload preparation waits for admission and receives the original admission failure if preparation fails. IDs are process-local: **202 confirms in-memory admission, not restart recovery**. An HTTP disconnect after admission does not cancel; retry the identical request to discover its job. Streaming artifact bytes are stored on private disk, but job lookup, durable idempotency and automatic restart recovery are not implemented. The user explicitly deferred recovery work. Run one Relay process and do not restart it to recover an uncertain GPU reservation: first independently stop/inspect all relevant containers. Other applications and other Relay instances are outside this in-process GPU exclusion.

Legacy inline bounds: script UTF-8 bytes ≤256 KiB; JSON ≤2 MiB (for escaped source); two concurrent five-second body readers; four unfinished jobs per owner; 32 unfinished jobs globally and a separate 4096-record bound including retained terminal jobs. Terminal records default to 24 hours of retention, pruned on requests; new jobs snapshot the configured `blender.storage.retention_ms`. New requests return 429 if history/queue is full; records are not prematurely discarded to make room. Legacy PNG memory is capped at 64 MiB, with maximum frame bytes reserved before admission; exhausted capacity rejects new work instead of evicting unexpired PNGs. Inline source is retained only while queued/running and is released after cancellation/completion. Status/download/cancel accept no body. The additive upload API below supports `.blend`, uploaded Python, rectangular frames and ZIP/MP4 output. [Project ZIPs](blender-project-zip.md) can provide local assets; host paths, network dependencies and Eevee remain unavailable.

## Streaming uploaded scenes and animation

Build the current image (it includes `stream-bootstrap.py` and container-local FFmpeg), pin its immutable ID, and configure **both** the existing upload service and a separate private artifact root. Roots and all their ancestors must have operator-only ACLs; the confirmation flags attest this requirement, because portable Node APIs cannot verify Windows ACLs.

```powershell
$env:ALORBACH_RELAY_RENDER_UPLOADS_ENABLED = '1'
$env:ALORBACH_RELAY_RENDER_UPLOADS_ROOT = 'C:\PrivateRelay\uploads'
$env:ALORBACH_RELAY_RENDER_UPLOADS_PRIVATE_ROOT_CONFIRMED = '1'
$env:AI_MODEL_RELAY_BLENDER_ARTIFACT_ROOT = 'C:\PrivateRelay\blender-artifacts'
$env:AI_MODEL_RELAY_BLENDER_ARTIFACT_PRIVATE_ROOT_CONFIRMED = '1'
$env:AI_MODEL_RELAY_BLENDER_STREAM_TIMEOUT_MS = '1800000'
```

Upload and finalize a scene through `/v1/relay/render/uploads` as described in [render-upload-store.md](render-upload-store.md), then submit its `upload.id` under the **same Origin and pairing token**:

```json
{"request_id":"animation-001","payload":{"upload_id":"00000000-0000-4000-8000-000000000001","input_type":"blend","backend":"cuda","frame_start":1,"frame_end":300,"frame_step":1,"width":1080,"height":1920,"fps":30,"samples":8,"output_format":"both"}}
```

`input_type` is `blend`, `python`, or `project_zip`. A standalone `.blend` must include its needed assets (pack them in Blender); a `project_zip` may instead contain the scene and relative assets as described in [Project ZIPs](blender-project-zip.md). Host paths are not supported. `.blend` loading uses `--disable-autoexec` and `use_scripts=False`; Python scene execution still requires the existing local operator opt-in. This prevents automatic Python execution from ordinary blend files, but does not turn the shared GPU into an isolated resource.

`output_format` is `png_zip` (default), `mp4`, or `both`. The first returns one ZIP with `frame-000001.png`, etc.; the second returns one H.264/yuv420p MP4; `both` returns one ZIP containing the PNG sequence and `animation.mp4`. Frame entry numbers are sequential output ordinals; requested Blender frame numbers come from the inclusive start/end/step range. FPS sets the output playback rate. The manifest contains one `artifacts/result` URL, MIME type, byte length and SHA-256. Downloads are streamed with `Content-Disposition: attachment`. Publication waits for strict streaming integrity checks; scene-generated content still does not prove its artistic meaning or that Python used the intended scene. The host never extracts these archives or chooses paths from their contents.

Defaults and bounds (see [blender-resource-settings.md](blender-resource-settings.md) for persistent profiles, individual limits and effective-timeout reporting):

- Scene upload: finalized and owner-bound, 256 MiB by default, configurable up to 8 GiB for `.blend`; uploaded Python remains capped at 256 MiB. The upload store defaults to 128 retained uploads per principal and 512 globally; Blender artifact workspaces have the same count limits per owner and globally. Byte, retention and concurrent-job limits also apply. Production input streams directly from the leased upload store into Docker stdin with an eight-byte length; no whole-file Buffer is assembled. The upload stays pinned while queued/running and is released after settlement, so deletion/TTL cleanup cannot race execution.
- Frame range defaults to 1..1, step 1; indices 1..1,000,000; 300 output frames under the balanced profile, configurable up to 3600. Width/height default 1080x1920; each 64..3840, at most 8,294,400 pixels. MP4 requires even dimensions. FPS 1..60 (default 30); samples 1..128 (default 8). CUDA is the default. Uploads also support OptiX when enabled.
- Streaming render runtime defaults to 30 minutes under the balanced profile; saved profiles/individual values support up to 24 hours. An explicitly set `AI_MODEL_RELAY_BLENDER_STREAM_TIMEOUT_MS` is a hard operator ceiling from 1 ms through 24 hours; when unset it imposes no additional shorter ceiling. The effective timeout is the minimum of profile and explicit environment ceiling, reported by `blender_effective` and snapshotted in each job. Legacy inline timeout remains 60 seconds by default. Render timeout includes input transfer and rendering. Separate Docker control/removal calls are bounded; clean video verification has its own frame-scaled container deadline, bounded by the effective job timeout.
- The balanced streaming profile uses 2 CPU equivalents, 2 Blender threads, CPU shares 128, nice 10, 100 ms inter-frame pauses and a 5 GiB memory+swap cap. Profiles/individual values configure CPU resources and memory up to 16 GiB; memory must exceed configured input by at least 4 GiB. Fixed controls remain 128 PIDs, no networking, no host mounts, read-only root, non-root UID/GID 10001 and default seccomp. Input staging `/tmp` tmpfs equals configured input plus 512 MiB; output `/output` tmpfs remains 768 MiB. The container per-file cap is the greater of configured scene input and 512 MiB; validated PNG/video outputs retain smaller limits. tmpfs consumes container RAM, not reserved disk. Large input requires enough Docker/WSL memory; this is not an independently quota-enforced Docker disk volume. CPU controls and inter-frame pauses do not guarantee GPU priority or VRAM isolation.
- One PNG is produced at a time (at most 32 MiB), copied in 64 KiB blocks into a nonseekable ZIP stream and/or FFmpeg stdin, then deleted. The full frame sequence and complete ZIP are never accumulated in Node memory or container tmpfs. Video output is limited to 512 MiB; FFprobe inside the container checks the exact encoded frame count to reject early `-fs` termination. The combined download is limited to 3 GiB under the balanced profile, configurable up to 40 GiB, enforced by both the runner and private artifact store. Docker stderr is drained/discarded with a 64 MiB cap; it is never returned as source/log data.
- The server enforces one shared upload-plus-artifact payload budget, defaulting to 50 GiB and configurable through `blender.storage.max_total_bytes`. Before new reservations it reconstructs both configured stores under their exclusive locks. Uploads reserve their declared size once, including when several jobs pin the same upload; artifact workspaces additionally reserve control inputs and maximum output before Docker starts. The existing independent ceilings also apply: artifact workspaces have 50 GiB global/per-owner limits, and upload storage defaults to 64 GiB globally and 32 GiB per principal. Each job separately checks pinned input plus control record plus reserved output against its 50 GiB service budget. After committed publication, artifact accounting shrinks to actual immutable output plus the small settings record; active output reservations retain their full maximum. Queued cancellation creates no artifact reservation; confirmed failures remove their workspaces. Unconfirmed container termination keeps worker/quarantine reservations. Uploads and artifacts default to 24-hour retention, configurable through `blender.storage.retention_ms`; an explicit upload-service TTL overrides that setting for uploads. Each new job snapshots retention; published artifact retention starts at publication. Cleanup runs every minute and on relevant new submissions, while active leases, workers and readers delay deletion and remain charged. A smaller shared budget preserves existing data and blocks new allocations until usage falls. Available output disk space is checked before reservation; other writers can consume space afterwards. Logical payload quotas exclude metadata/filesystem overhead and are not a free-disk-space guarantee. See [shared storage settings and recovery](render-storage-budget.md).

`src/render-blender-integrity.js` validates while bytes stream to a pending artifact-store file; failure prevents its atomic publication. It accepts only this producer's uncompressed ZIP64 stream: fixed entry names/order/count, exact local/data-descriptor/central-directory/end records, no encryption/compression, matching sizes and CRCs, no trailers or symlink entries. PNGs require exact declared RGB8 dimensions, chunk CRCs, complete chunk order, and streaming zlib output with the exact expected pixel-row byte count and valid filter bytes. APNG animation chunks (`acTL`, `fcTL`, `fdAT`) are rejected. Other ancillary chunks remain bounded opaque bytes; no host EXIF/text decoder is invoked. Deflate bombs fail when their bounded expected pixel count is exceeded. The validator uses bounded pipe/read buffers, rather than collecting an archive or full decoded image.

MP4 box structure is checked while the video bytes stream into a **separate clean verifier container**. This container never executes scene code, imports Blender or receives GPU access. It has network `none`, read-only root, non-root user, no host mounts/capabilities, the snapshotted CPU quota/shares/thread settings and nice value, a 1 GiB memory+swap cap, 576 MiB tmpfs and a 512 MiB video file cap. FFprobe verifies exactly one H.264/yuv420p video track, exact dimensions, nominal/average FPS, decoded frame count and total duration. Every frame's presentation timestamp and duration must follow the declared constant cadence, allowing microsecond rounding and at most 1/1000-frame timing tolerance. The metadata probe is bounded to 256 KiB plus one overflow-detection byte. Per-frame probe records are checked incrementally with bounded line lengths instead of collecting the entire frame list. Probe/decode subprocess deadlines scale from two minutes up to one hour with the expected frame count; the independent verifier container also has its own outer deadline. FFmpeg then decodes every frame with fatal-error handling. This stages only the bounded MP4, never the full ZIP/PNG sequence. Its daemon-confirmed removal is required too; unconfirmed removal fails closed. A scene writing arbitrary bytes directly to fd3 and exiting zero cannot publish a completed artifact.

No recovery actions, service changes or computer restart are part of this API. Store locks and active-worker markers fail closed after interruption; an operator must independently verify the former process/container is stopped before manual reconciliation. Automatic recovery remains deferred.

### Historical streaming HTTP validation (2026-11-29)

The results below predate the configurable resource profiles and extended input/frame/output limits. They do not establish real rendering at the new 8 GiB input, 3600-frame or 40 GiB output ceilings. Rebuild and pin a current image before relying on the updated bootstrap and verifier contracts.

Historical image built from the checksum-verified official archive: `sha256:7bc0ada5d1fc6ec9938aff1b47427c8fbc9ba3cf9efeee10715283ed946a799d`. On Windows Docker Desktop/WSL2 with RTX3060, an isolated ephemeral HTTP server exercised actual owner-bound chunk upload/finalize, shared GPU scheduling, CUDA rendering, streaming ZIP/PNG integrity checks, independent clean-container MP4 decoding, artifact-store publication and streamed downloads. The table records image `362adfeb…` before the subsequent APNG/timing/probe-output review fixes; the final image additionally passed the same three-frame HTTP render with strict per-frame timing checks in 4.433 seconds. The current running Relay and other services were not restarted or reconfigured.

| Input/output | Frames/resolution | FPS/samples | Wall time | Download bytes |
| --- | --- | --- | --- | --- |
| Python, PNG ZIP + MP4 | 300 × 1080×1920 | 30 / 1 | 161.937 s | 767,555,201 |
| `.blend`, PNG ZIP + MP4 | 3 × 1080×1920 | 30 / 1 | 4.425 s | 7,933,474 |
| Python, direct MP4 | 3 × 1080×1920 | 30 / 1 | 4.351 s | 270,517 |
| Python, PNG ZIP | 3 × 1080×1920 | 30 / 1 | 4.309 s | 7,662,793 |

These are simple own synthetic scenes, not a performance guarantee for arbitrary scenes or high sample counts. All ZIP CRCs, PNG dimensions and requested frame counts were checked without host extraction; direct MP4 dimensions/fps/frame count were independently checked with host FFprobe. The complete 300-frame artifact was additionally revalidated against the final APNG/PNG/ZIP parser and the final image's bounded cadence-aware clean video verifier in 13.085 seconds, without rerendering. Each created render/verifier container was independently confirmed absent afterward. Actual scene Python deliberately writing forged ZIP bytes or a structurally plausible invalid MP4 to fd3 and exiting zero produced failed jobs with no published artifact; all their containers were independently absent too. The bootstrap requires an available CUDA device and disables CPU fallback. GPU resource isolation is still not claimed.

Run `node test/blender-stream-routes.test.js` for mocks. The mock exercises streamed input/output beyond pipe-buffer size, four queued cancellations and three failures without reservation leaks, owner access, idempotency, admission failure replay and cleanup-failure shutdown readiness. `test/blender-stream-integrity.test.js` covers fragmented valid ZIP/PNG, CRC/path/count/trailer corruption, pixel/filter bounds, deflate bombs and forged MP4 rejection; the preparation/sandbox tests cover pre-container failures, removal confirmation, timeout/cancellation, rejected create with daemon-verified absence, and daemon-loss quarantine. For real tests set `RELAY_BLENDER_STREAM_E2E=1`, `RELAY_SMOKE_DOCKER`, `RELAY_SMOKE_IMAGE`, and an existing private `RELAY_STREAM_OUTPUT` parent. Optional `RELAY_STREAM_FRAMES=300`, `RELAY_STREAM_OUTPUT_FORMAT=png_zip|mp4|both`, and `RELAY_STREAM_BLEND_INPUT=<absolute .blend>` select the case; `RELAY_STREAM_FRAUD=1` tests actual scene fd3 forgery with exit zero. `scripts/blender-blend-fixture.js` creates the small own blend fixture inside a separate networkless/read-only/no-host-mount container. The fixture generator buffers this small test fixture; the HTTP execution path streams actual uploaded scene files.

## Contract and trust boundary

The construction-time switch is named `labTrustedPythonOnly` for compatibility with the earlier smoke runner; the HTTP coordinator derives it exclusively from local `AI_MODEL_RELAY_BLENDER_ALLOW_PYTHON=1`. This flag is rejected in request payloads and cannot be toggled by clients. The operator configures an absolute `dockerExecutable`, an immutable local `imageId` matching `sha256:<64 lowercase hex>` and a timeout (1–3600000 ms, default 60000 for inline jobs). The legacy HTTP coordinator provides an already-opened Readable over its owner-validated inline script, not a filesystem path. The standalone legacy runner also supports an internal `openScene(workspace_id, {signal})` callback, whose caller must establish ownership; a UUID alone grants no authority. The runner never mounts or traverses host store paths. The following payload/PNG contract describes the compatible legacy path; the new upload contract is described above.

Payload accepts only:

```js
{ workspace_id: '<lowercase UUID v4>', backend: 'cuda', frames: 1, size: 256, samples: 8 }
```

Frames: 1–3; square dimension: 64–512; samples: 1–32. Unknown fields and all other backends fail validation. CUDA was smoke-tested. The historical CUDA-only image lacked OptiX in Docker Desktop/WSL2 (error 7804, missing OptiX runtime); Eevee remains unvalidated and is rejected. Availability describes local configuration, not a fresh daemon/GPU readiness probe. The authenticated render-capabilities response includes this under `blender_sandbox`; its separate host-detection sandbox flags still describe only host probing.

Input acquisition and reading are bounded to 5 seconds each, and source is limited to 256 KiB. The host only reads bytes; it never imports or evaluates scene Python. The fixed bootstrap inside the image receives a four-byte unsigned big-endian length followed by exact UTF-8 source over Docker stdin. Arbitrary Python runs only inside the container. No host bind mounts or volumes are supplied at all. This avoids Windows mount/reparsepoint output-extraction ambiguity.

Output uses bounded stdout lines `RELAY_FRAME:{"index":1,"data":"<base64>"}`. Host collection is limited to 8 MiB stdout and 1 MiB stderr. Frames are limited to 2 MiB each, exact expected indices, canonical base64, complete chunk boundaries/order, every chunk CRC32, mandatory IHDR/IDAT/IEND, supported RGB/RGBA 8-bit noninterlaced headers, bounded zlib decompression with exact pixel-row byte count and valid filter bytes, and no trailers. Unknown critical chunks are rejected; all ancillary metadata is stripped before returning the PNG. Returned bytes remain untrusted: the host does not trust rendering claims emitted by the scene. A malicious scene can forge its own result bytes. Downstream publishing/preview requires the artifact layer's own validation. No tar extraction, client-selected output paths, host filesystem traversal, symlink following, or reparsepoint handling is performed by this runner.

## Fixed container controls

- Explicit local Docker endpoint: Windows Docker Desktop Linux engine named pipe, or Linux `/var/run/docker.sock`. No remote daemon configuration is inherited.
- `--pull never`; operator must build and explicitly pin the immutable local image ID.
- Non-root UID/GID 10001; read-only root filesystem; no capabilities; no-new-privileges; Docker's default seccomp (never unconfined).
- Network `none`; no mounts of the Docker socket, credentials, store, or other host folders.
- GPU device 0; CPU quota/shares/thread count and nice use the job resource snapshot; 4 GiB memory and equal memory+swap limit; PID limit 128; shared memory 64 MiB; no core dumps; per-file size limit 16 MiB.
- `/tmp` bounded 512 MiB tmpfs; `/output` bounded 64 MiB tmpfs; both nosuid/nodev/noexec. Container log driver `none` prevents unbounded daemon log files.
- Docker CLI runs without a shell, with a minimal environment that excludes user Docker configuration, contexts, proxies, and credentials.

GPU device access still shares the host driver and does not provide a VRAM quota or hard GPU-time preemption. This is a container boundary, not a proof against GPU/driver/kernel vulnerabilities. External host assets, arbitrary packages, network dependencies and scene files larger than the stated input limit remain outside the contract. The controls listed immediately above describe the legacy inline path; the bounded streaming tmpfs/file-size settings are listed in its own section.

## Cancellation and termination

The runner attaches to a previously created random-name container. Cancellation, timeout, CLI error, excess output, invalid output, and normal completion all converge on **daemon `container rm --force <generated-name>`**, which removes the entire container including scene subprocesses. Killing only `docker.exe` never counts as stopping Blender. Removal acknowledgement must succeed and name the expected container, or a fresh successful daemon inventory using the exact generated-name filter must independently show it absent. A rejected create can therefore fail cleanly when no container was created; a CLI error/error string alone never establishes absence. If absence remains uncertain, `termination_confirmed: false` is returned and further runs are rejected by quarantine.

On normal render completion the runner also requires an inspected exited/not-running state, exit code zero and no OOM kill. Container removal happens before any result is returned. The smoke script independently checks that Docker inspection reports the container absent after normal completion, cancellation and timeout, including a synthetic scene that spawns `/bin/sleep`.

Streaming `png_zip` jobs can expose a partial ZIP after a render timeout, but only after daemon-confirmed container removal. The coordinator retains private staging until at least one complete PNG entry has passed PNG/chunk/ZIP CRC, pixel/filter, dimension and bounded zlib validation. It discards an incomplete last entry, generates a new ZIP64 central directory, and performs a second strict streaming validation that requires the complete regenerated ZIP ending before committing storage. Normal PNG-only results are also normalized into ZIP64; the PNG payloads are preserved byte for byte. Both input and regenerated-output limits remain enforced; no raw artifact spool or host extraction is used.

A recovered job remains `status: failed`, `code: blender_timeout`, with `partial: true`, `frame_count` and `expected_frame_count`. Its download is named `partial-render.zip`, with `X-Relay-Partial: true` and `X-Relay-Frame-Count` headers. Status-aware existing clients continue to see a failed render, never a completed requested sequence. MP4/combined jobs, cancellation, parser/integrity/quota/storage/sandbox failures, zero complete frames and unconfirmed termination never expose partial output. PNG buffering is O(the 32 MiB encoded-frame cap plus frame-count metadata), with additional bounded stream/zlib and source-owned buffers; the cap is not a process-RAM limit. `node test/blender-partial.test.js` and `node test/blender-partial-routes.test.js` exercise the repacker and the runtime publication gates.

## Build from official sources

Use the supplied build script with an **operator-provided existing official archive and checksum list**; the archive is intentionally not committed to Git:

```powershell
.\sandbox\blender\build.ps1 -ArchivePath 'C:\Downloads\blender-4.5.9-linux-x64.tar.xz' -ChecksumPath 'C:\Downloads\blender-4.5.9.sha256' -BuildParent 'C:\Users\AL\Documents\Codex\dedicated-blender-builds'
```

The script checks the official-list hash and immutable pinned hash before creating a unique build context, copies the user-provided archive into that context, builds, and prints the immutable image ID. It never downloads or installs host drivers. The Dockerfile rechecks the archive hash before extraction. The longer manual equivalent is below.

Build in a dedicated directory outside the repository. Copy the tracked `sandbox/blender/Dockerfile`, `.dockerignore`, `bootstrap.py`, `stream-bootstrap.py`, `verify-video.py`, and `video-checks.py` there. Download only:

- [Official Blender 4.5.9 Linux x64 archive](https://download.blender.org/release/Blender4.5/blender-4.5.9-linux-x64.tar.xz)
- [Official checksum list](https://download.blender.org/release/Blender4.5/blender-4.5.9.sha256)

Expected archive SHA256: `dcdc3eca6c9825bb35a8033b689c053f3cb5a9b0cd2a61b2eac2a49436b4ad3d`. Verify against the downloaded official checksum list before building. The Dockerfile independently verifies this hash again before extraction.

Pinned official base: `ubuntu:24.04@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b`.

```powershell
$buildPath = 'C:\Users\AL\Documents\Codex\your-dedicated-blender-build'
New-Item -ItemType Directory -Force -Path $buildPath | Out-Null
Copy-Item sandbox\blender\Dockerfile,sandbox\blender\.dockerignore,sandbox\blender\bootstrap.py,sandbox\blender\stream-bootstrap.py,sandbox\blender\verify-video.py,sandbox\blender\video-checks.py -Destination $buildPath
curl.exe --fail --location https://download.blender.org/release/Blender4.5/blender-4.5.9-linux-x64.tar.xz -o "$buildPath\blender-4.5.9-linux-x64.tar.xz"
curl.exe --fail --location https://download.blender.org/release/Blender4.5/blender-4.5.9.sha256 -o "$buildPath\blender-4.5.9.sha256"
$expected = ((Get-Content "$buildPath\blender-4.5.9.sha256" | Where-Object { $_ -match 'blender-4.5.9-linux-x64.tar.xz$' }) -split '\s+')[0]
$actual = (Get-FileHash "$buildPath\blender-4.5.9-linux-x64.tar.xz" -Algorithm SHA256).Hash.ToLower()
if ($actual -ne $expected -or $actual -ne 'dcdc3eca6c9825bb35a8033b689c053f3cb5a9b0cd2a61b2eac2a49436b4ad3d') { throw 'Blender checksum mismatch' }
docker build --pull --tag relay-blender-prototype:4.5.9 $buildPath
docker image inspect relay-blender-prototype:4.5.9 --format '{{.Id}}'
```

Record the returned image ID in operator configuration. The tested image on 2026-11-29 was `sha256:10f27f612c8191ce3fc150b848ea4c91f0a5b84b36f275c19b17a58730699bca`. A rebuild may have a different ID: Ubuntu library packages intentionally come from current signed official repositories, so this is a source/hash-verifiable build procedure, not a byte-for-byte reproducible distro snapshot. Do not substitute a mutable tag in runner configuration. No host driver installation or WSL OptiX library workaround is part of this build.

## Validation

```powershell
node test\render-blender-sandbox.test.js
$env:RELAY_SMOKE_DOCKER = 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'
$env:RELAY_SMOKE_IMAGE = '<immutable image ID from docker image inspect>'
$env:RELAY_SMOKE_OUTPUT = 'C:\Users\AL\Documents\Codex\your-dedicated-smoke-output'
node scripts\blender-sandbox-smoke.js
```

The smoke is an explicit local operator action, with an own synthetic scene; serialize it with other GPU work. On 2026-11-29, Windows Docker Desktop/WSL2 RTX3060:

- Mock tests passed for strict validation, fixed arguments, absent host mounts, bounded input/output, missing/duplicate output, timeout, cancellation, whole-container removal and quarantine.
- Real stdin-only runner: two 256×256 CUDA frames completed, `success: true`, `termination_confirmed: true`.
- Real cancellation and real timeout against a scene spawning a sleep subprocess both returned controlled failures with `termination_confirmed: true`.
- Independent daemon inspection confirmed **No such object** after each of the three runs. No test containers remained.
- No reboot, host driver modification, service modification, weakened seccomp, host Python evaluation, or HTTP integration was used.

The HTTP coordinator now implements owner-scoped in-memory admission, shared JobManager scheduling, validated PNG retention and cancel/shutdown forwarding. Persistent GPU scheduling/quarantine and daemon-loss/orphan recovery remain explicitly deferred. The older trusted-lab results above predate this HTTP integration.

### GPU-memory-limit feature probe (2026-11-29)

Official NVIDIA Toolkit 1.20.1 release notes introduce `NVIDIA_GPU_MEMORY_REQUEST` and `NVIDIA_GPU_MEMORY_LIMIT` with driver R615+: https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/release-notes.html

The host driver reports 617.14 and Docker Desktop advertises an NVIDIA runtime, but the installed toolkit version was not discoverable through ordinary executable paths in Docker Desktop's WSL distribution. A no-allocation container probe setting REQUEST=32/LIMIT=64 MiB started without an error, exposed no identifiable injected NVIDIA application profile, and `nvidia-smi` still reported the full 12288 MiB physical GPU. This is **not evidence that limits are enforced** (the physical-memory query alone cannot decide enforcement). No allocation/stress test or runtime/driver upgrade was performed. The runner therefore does not claim GPU memory isolation and rejects Python execution by default; operator opt-in explicitly accepts this limitation.

### Post-review validation

After adding the construction-time trusted-lab gate and full PNG validation, the real smoke was repeated successfully on 2026-11-29: two CUDA frames passed chunk/CRC/IDAT/inflate validation and had all ancillary metadata stripped; cancellation and timeout both confirmed full container removal including the synthetic subprocess case. These are trusted local lab results, not evidence of untrusted-Python GPU resource isolation. Default construction without the lab gate still refuses scene execution before store access or Docker invocation.

The paired HTTP integration was then tested on a separate ephemeral local server, using the same immutable image: CUDA render and PNG download succeeded; a preexisting upscale held Blender queued; owner/idempotency, queued cancellation, running cancellation and runtime timeout passed. Independent Docker inspections confirmed all three created containers absent. Mock tests additionally cover malformed/oversize inputs, wrong credentials, cross-owner cancellation/download, conflicting concurrent retries, quarantine retaining the GPU slot, and shutdown waiting for removal or rejecting readiness when termination is uncertain. Run `node test/blender-routes.test.js` for mocks; set `RELAY_BLENDER_E2E=1`, `RELAY_SMOKE_DOCKER` and `RELAY_SMOKE_IMAGE` for the real test (requires Docker pipe/socket access). It neither reconfigures nor restarts the running Relay.

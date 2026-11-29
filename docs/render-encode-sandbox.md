# Isolated NVENC worker

`createEncodeSandbox` in `src/render-encode-sandbox.js` executes FFmpeg only in a
Linux Docker container. There is no host executable fallback. The operator must
build `sandbox/encode/Dockerfile`, inspect the resulting immutable `sha256:…`
image ID, and supply an absolute Docker CLI path and that ID. It uses only the
local Docker socket, never inherited Docker contexts, endpoints or credentials.
GPU hardware and driver support for NVIDIA container video are required. A missing
NVENC encoder/driver fails the job; it does not select a software encoder.

The worker accepts `upload_id` (v4 UUID), `source_mime_type` (`video/mp4`,
`video/quicktime`, `video/webm`), `preset` (`h264-nvenc` or `hevc-nvenc`),
`duration_seconds` (positive, at most 600; default 600), and even `width`
(64–3840; default 1920). Unknown fields are rejected. Output is fragmented MP4
with AAC audio, bounded by 3840×2160 and 600 seconds. Source is limited to 256 MiB,
output to 512 MiB, and runtime to 15 minutes by default (operator ceiling 30).
The container has no user-configured host volumes or bind mounts. The NVIDIA
container runtime implicitly injects host GPU driver libraries/devices; this is
reported as `nvidia_driver_injection: true`, separately from
`user_configured_host_mounts: false`. Docker `--network none` removes external
network interfaces but leaves the container's loopback interface available
(`network: 'none_with_loopback'`). The container has no Linux capabilities or writable root; tmpfs,
2 GiB RAM, two CPUs, process count and file size are bounded. Docker cannot
isolate GPU memory/time or protect the host from a vulnerable GPU driver.

Integration contract:

1. Authenticate/pair and validate the job envelope before acquiring the upload.
2. Pin the completed upload with the existing owner-scoped upload capability;
   derive MIME from the upload metadata and reject unsupported/oversize input.
   MIME in an HTTP request must match that metadata.
3. Reserve the shared GPU lane with the existing job coordinator. Call
   `runStream(settings, { signal }, pinned.open(), privateArtifactWritable)`.
   The input is raw uploaded bytes, without a length prefix. `upload_id` is a
   coordinator identity, never a filesystem path.
4. Keep the artifact private after `success === true` and
   `termination_confirmed === true`: these establish worker execution only,
   not valid media. Encoding returns `content_verified: false` and
   `publication_approved: false`. End the private artifact feed and call
   `verifyVideo(settings, immutablePrivateArtifactReadable, signal)` before any
   commit. It runs a fresh CPU-only `runc` container with
   `NVIDIA_VISIBLE_DEVICES=void`, no GPU selection, and its own read-only sandbox.
   A successful verifier returns `content_verified: true`; publication still
   belongs to the coordinator. The exact verified bytes must remain immutable
   through commit; never verify one stream and publish another mutable file.
   Absence/failure of verification MUST reject publication.
   Availability continues reporting `operational: false` because HTTP/coordinator
   integration and durable recovery remain absent; `content_verification_available`
   indicates only that the verifier configuration is present, not runtime health.
   `execution_configured` only checks operator configuration, not hardware health.
   This worker leaves the destination open; the coordinator ends the private
   artifact feed after execution, then commits only after successful verification.
   The artifact store must reserve quota for 512 MiB before execution.
5. Release the pinned source and GPU lane only after confirmed termination.
   An unconfirmed result quarantines this worker. Retain the external resource
   reservation and require operator recovery; creating a new runner is not
   recovery. Quarantine is instance-local and not restart-persistent. Therefore
   integration MUST persist the quarantine/resource reservation in its durable
   job store and refuse new encoding after restart/replacement until the operator
   has independently confirmed absence of the old CLI processes and containers.
   Without that durable coordinator barrier this worker MUST NOT be enabled.
   A failed create also requires daemon-confirmed absence. A killed Docker CLI
   must emit `close` within the bounded grace interval (default 1 second, operator
   range 1–5000 ms); otherwise quarantine applies even if container removal succeeds.

The existing HTTP encode endpoint remains disabled until that integration is
installed. Unit tests mock the Docker CLI to verify container arguments,
cancellation/timeout, failed starts, output quota and daemon cleanup barriers.
Pure Python tests exercise synthetic MP4 boxes, stream metadata and decoded-frame
records. The independent verifier validates bounded top-level fragmented-MP4 boxes
and uses FFprobe for nested container/stream parsing. It accepts exactly one
H.264/HEVC YUV420 video track matching the requested preset and at most one AAC
audio track. It bounds dimensions, durations (250 ms mux/padding tolerance),
timestamps, frame counts, audio channels/rate, and checks every decoded frame's
format/dimensions and strictly increasing timestamps. Video is limited to 240 fps
and 144000 frames, audio to 120000 decoded frames. A separate FFmpeg pass fully
software-decodes every track with error escalation and no duration truncation.
Extremely low/high frame rates, unusual audio and timestamp layouts may therefore
be rejected even if the encoder accepts them. Parsing is container-only; neither
the verifier nor the encoder falls back to host tools.

On 2026-11-29, a separately built image and isolated real Docker smoke accepted a
256×256 one-second H.264/AAC fixture, rejected malformed/truncated MP4, and encoded
both NVENC presets followed by CPU verification. The initial 64×64 test failed
because this GPU's encoder requires larger dimensions; requested sizes can fail
according to device capabilities. The smoke is deliberately small, and establishes
neither long-video performance nor general compatibility. Reproduce using:

```
node scripts/encode-sandbox-smoke.js ABSOLUTE_DOCKER_PATH sha256:BUILT_IMAGE_ID
```

Build and test on the intended machine, implement the durable quarantine barrier
and authenticated coordinator, then validate those before enabling this backend.

# Optional CUDA ASR worker (unconnected)

`src/asr-sandbox.js` is an isolated optional backend building block used by the
disabled-by-default [ASR coordinator](asr-coordinator.md); it does not replace the
existing ASR backend or provide a package installation flow. `availability()` intentionally reports `operational: false`,
`connected: false`, and `verified: false`; configuration alone is not GPU or model
verification. The default worker is disabled. No real container, dependency stack,
model snapshot, GPU execution, or transcription accuracy was verified here.

The operator must prepare an immutable CUDA Linux base image containing
`/usr/bin/python3`, numpy, CTranslate2, faster-whisper and matching CUDA/cuDNN
libraries; independently review and pin those dependencies. Place a complete,
verified CTranslate2 Whisper model snapshot under `sandbox/asr/model/`, then build
the Dockerfile with `--build-arg ASR_BASE_IMAGE=<image>@sha256:<digest>` and record
the resulting local image ID. This recipe intentionally supplies no default base,
downloads no packages or weights, and does not claim reproducible provisioning.
Model weights are embedded in the read-only image, never mounted from the host.

For an explicit integration experiment, construct `createAsrSandbox` with
`enabled: true`, an absolute `dockerExecutable`, a local `imageId` in
`sha256:<64 lowercase hex digits>` form, and optionally `timeoutMs` (maximum
30 minutes). Call `run({language: 'de'}, {signal}, readable)` with a Node Readable
containing mono, 16 kHz, signed 16-bit PCM WAV. `language` may be omitted for
detection. Arbitrary media/container formats, file paths, scripts, model names,
download flags, CPU devices and caller-defined options are rejected. Future API
wiring must use an authenticated upload capability and retain the existing API;
this worker does not establish such a capability itself.

Input streams are piped with backpressure and a 20 MiB hard byte limit. The
container validates PCM WAV metadata and actual samples, limiting audio to ten
minutes. GPU inference uses device 0, float16, and a fixed offline model path;
CUDA failure terminates the job. JSON output is collected with an 8 MiB ceiling,
validated only after confirmed successful container exit, and returned with word
timestamps, segment timestamps, text, detected language, duration and derived
SRT. This is bounded batch ASR, not live partial-transcript streaming. Failure
returns an opaque code and releases no partial transcript or parser logs.

Execution uses the default local Docker socket with an isolated client
environment, immutable image ID, `--pull never`, no network, no host mounts,
read-only root, non-root UID, dropped capabilities, no-new-privileges, bounded
CPU/RAM/PIDs/tmpfs/output, and no persistent container logs. Timeout, cancellation
and every attempted create are followed by forced removal. Unconfirmed cleanup
quarantines that worker instance. Killing the attach client alone is never
treated as stopping the GPU job.

A relay process crash can leave a container running. Crash recovery and a
process-wide or cross-process GPU lock are explicitly deferred: the current busy
flag and quarantine apply only to one worker instance. Separate instances or
processes can otherwise start concurrent GPU jobs. Keep this backend disabled
until coordinated GPU locking and container recovery have been implemented and
verified; an operator must inspect and remove orphaned `relay-asr-*` containers.

Docker GPU access shares the host driver and does **not** enforce per-job VRAM
or GPU-time quotas. This worker processes audio data with fixed code; it is not
a safe way to execute user-provided Python. Before exposing it, independently
review the exact image and model, exercise real GPU execution plus timeout and
abort removal, and confirm capacity policy and audio accuracy. Existing host ASR
paths remain separate; a failed sandbox request must never fall back to them.

Run the isolated regression checks with `node test/asr-sandbox.test.js` and
`python sandbox/asr/test_asr.py`. They use fake Docker processes and WAV fixtures,
not a real CUDA runtime. These tests are intentionally separate from the existing
ASR suite while the backend remains disabled.

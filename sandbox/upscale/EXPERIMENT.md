# Isolated Real-ESRGAN experiment

This directory adds an independently runnable research image. The Relay's
`src/upscale-sandbox.js` remains disabled and has no connection to these files.
The experiment does not install host packages or change the running Relay.

Build from the repository root:

```powershell
docker build --pull=false --platform linux/amd64 -f sandbox/upscale/Dockerfile.experiment -t relay-upscale-experiment:20261130 sandbox/upscale
$image = docker image inspect relay-upscale-experiment:20261130 --format '{{.Id}}'
node sandbox/upscale/experiment-run.cjs $image
node sandbox/upscale/experiment-run.cjs $image --no-gpu
```

The build uses the official Python 3.11.14 slim Bookworm image by registry
digest. `experiment-artifacts.json` pins every Linux/amd64 CPython 3.11 wheel,
source file and checkpoint by length and SHA-256. Installation is offline with
`--require-hashes`, followed by `pip check`. The network-enabled build stage
downloads only these pinned public artifacts. The runtime has no downloads.
`experiment-plan.ps1` is a metadata-only tool to deliberately regenerate the
lock; running it requires review of the resulting lock diff before rebuilding.
The compressed artifact download is approximately 3.24 GB. Allow at least
15 GB of free Docker storage for intermediate and installed layers.

Torch 2.5.1 uses CUDA 12.4 and cuDNN 9; PyAV 18.1.1 bundles FFmpeg 8 libraries.
The official existing image upscaler's Real-ESRGAN commit
`a4abfb2979a7bbff3f69f58f58ae324608821e27` and exact x2plus/x4plus model
hashes are retained. BasicSR 1.4.2 is pinned to commit
`651835a1b9d38dbbdaf45750f56906be2364f01a`.

The build extracts the official RRDB architecture, its three required helpers
and the official `RealESRGANer` class. This avoids importing BasicSR training,
torchvision, face restoration and DCN code. Registry decoration is removed;
the architecture and inference implementation remain the upstream code.
The checkpoint load uses `weights_only=True`, URL downloading raises an error,
and progress messages go to stderr to preserve the binary output channel.
Original source files and both upstream licenses remain in `/opt/provision`.

`experiment.py` runs native 2x or 4x CUDA float16 inference, tile 128, using the
existing bounded Matroska pipeline in `upscale.py`. Decoder, encoder and pixel
conversion threads are explicitly limited; OpenCV/OpenBLAS are also bounded.
H.264 encoding uses CPU libx264. Input restrictions, exact timestamp checks and
PCM payload/timing checks are unchanged. No CPU model inference fallback exists.

`experiment-run.cjs` only runs operator acceptance; it accepts a complete local
image ID, never a tag or an image pull. External networking is disabled and
there are no host bind mounts. An internal tmpfs and GPU-runtime mounts remain.
The container has a read-only root, non-root UID 10001, private IPC, dropped capabilities,
no-new-privileges, 3 GiB RAM, 2 CPUs, 64 PIDs and a 512 MiB tmpfs. Acceptance
has a 240-second timeout. The launcher force-removes its own uniquely named
container and independently verifies that it is absent before reporting success.
The optional operator-only `--no-gpu` mode omits GPU passthrough, explicitly sets
`NVIDIA_VISIBLE_DEVICES=void`, confirms `torch.cuda.is_available()` is false,
and runs the actual worker at scale 2. It passes only on exit 1, zero stdout
bytes, `CudaRequiredError` with the gate-specific `code=cuda_required`, stopped/non-OOM daemon state and
independently confirmed removal. Neither mode accepts user media or enables a
Relay route. Both reports include Docker create arguments, reproduction argv,
daemon state before removal, the removal/absence checks and PID/exit/signal/error
evidence for every synchronously reaped Docker CLI child.
The CUDA diagnostic is emitted specifically at the CUDA availability gate,
before input staging. A generic `ValueError`, empty-input rejection or other
downstream failure cannot make the no-GPU test pass.

Acceptance exercises actual x2 and x4 inference on four 32-by-32 video frames
with 40/80/40/120 ms frame durations. Both non-silent 48 kHz PCM and files
without an audio stream are checked. The fixture's source timeline must first match exactly;
the worker then decodes each result and verifies every frame PTS/duration plus
PCM stream properties, packet count, payload bytes and rational PTS/DTS/duration.
Reports include Torch/PyAV/FFmpeg/CUDA versions and peak allocated CUDA memory.

The observed 2026-11-30 run passed all four cases on an RTX 3060. The built
image ID is
`sha256:cbb9b88f23033f05a8160db466a79841983095bad98468ba4dbab9eabb06a330`
and its reported size is 6,111,842,929 bytes. `experiment-evidence.json` records
the measurements. `experiment-no-gpu-evidence.json` records a separate run
without GPU passthrough: exit 1, zero output bytes, `failed_closed`, independently
confirmed container removal. These records describe that exact image and run;
a source edit or rebuilt image requires fresh evidence.
`experiment-no-gpu-regression-evidence.json` records an additional real run
against the preceding image, which emitted only a generic `ValueError`. The
new runner correctly returned `failed_closed/no_gpu_rejection_unproved` for
that image and confirmed cleanup. This is an expected rejection, demonstrating
that an unrelated empty-input/downstream error cannot satisfy the CUDA gate.

## Worker protocol for a future coordinator

Entrypoint is `["/usr/local/bin/python", "/opt/relay/experiment.py"]`.
Pass exactly one argument, `2` or `4`, selecting native x2plus or x4plus.
Set `RELAY_UPSCALE_PROTOTYPE=offline-container-experiment` and run as UID 10001
inside the bounded Linux container described above. There are no file path,
model path, image tag, URL or arbitrary command arguments.

The worker reads one complete binary Matroska file from stdin through EOF. On
success stdout is one binary Matroska file, written only after complete decode
verification; stdout is not JSON. Exit 0 indicates success. Inference progress
goes to stderr. Rejection exits 1 with a small JSON diagnostic on stderr. A
coordinator must bound both streams, enforce the absolute timeout/cancellation,
and accept output only on successful worker exit and confirmed container cleanup.
The current manual launcher runs synthetic/no-GPU acceptance and does not expose this
binary protocol or accept user media.

| Contract | Exact supported bounds |
| --- | --- |
| Input container | Matroska, up to 33,554,432 bytes (32 MiB) |
| Input streams | Exactly one H.264 or FFV1 video; zero or one PCM `pcm_s16le` audio; no other streams |
| Input dimensions | Positive even width and height, each at most 512 |
| Timeline | At most 1,800 frames; nonnegative PTS and positive durations, exact integer milliseconds; no overlapping frames; PTS plus duration at most 60 seconds |
| Audio | PCM signed 16-bit little-endian, mono/stereo, positive sample rate up to 48,000 Hz; exact rational PTS/DTS/duration retained |
| Demux packets | Up to 4 MiB each; at most 10,000 nonempty audio packets |
| Output | Matroska, H.264/libx264, `yuv420p`, up to 134,217,728 bytes (128 MiB) |
| Output dimensions | Input dimensions multiplied by 2 or 4; maximum 2048 by 2048 (4,194,304 pixels) |
| Audio output | Stream copy; unchanged codec/rate/channel count, packet count/payload and rational timing; never synthesized, dropped or resampled |
| Inference | CUDA device 0, float16, tile 128, tile padding 10, no pre-padding; no CPU fallback |

Sub-millisecond timelines, unsupported audio codecs, missing frame durations or
any output timestamp/duration/PCM mismatch fail closed. The supported bounds
do not promise that every in-bounds media file is accepted. The 32-by-32 test
fixture does not exercise the maximum dimensions or media byte limits.

Passing these tiny fixtures is research evidence only. It does not establish
hard GPU-memory/time isolation, large or hostile input handling, OOM recovery,
production cancellation, color/HDR preservation, arbitrary audio support or
general media compatibility. Docker GPU access does not impose per-job VRAM
quotas. The Relay must remain disabled until those independent gates are met.

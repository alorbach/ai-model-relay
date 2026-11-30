# Disabled CUDA video upscale prototype

`src/upscale-sandbox.js` is unconnected and **strictly disabled**. Its `run()`
never starts Docker, Python, host upscalers, downloads or other processes, even
when constructed with `enabled: true` or `verified: true`. No server routes,
existing model contracts, package scripts or image upscaler behavior change.
Availability always reports enabled/operational/connected/verified false.

The isolated source experiment in `sandbox/upscale/upscale.py` demonstrates a
bounded CUDA frame pipeline using the existing Real-ESRGAN x2plus/x4plus model
IDs and exact checkpoint hashes. It is not accepted for production execution.
The image recipe supplies no default base or dependencies, downloads nothing,
and requires an independently reviewed immutable base plus operator-provided
checkpoints. A separate [isolated experiment](../sandbox/upscale/EXPERIMENT.md)
now supplies a checksum-pinned image and passed tiny real CUDA/VFR/PCM fixtures
at both scales. This is research evidence, not acceptance of a Relay launcher
or a general media/GPU security boundary.

The prototype accepts Matroska with one H.264/FFV1 video stream and at most one
PCM signed 16-bit little-endian audio stream (up to stereo/48 kHz). Input is
limited to 32 MiB, 512 by 512 pixels, 1,800 frames and a 60-second timeline.
CUDA inference is float16, tile 128, device 0, with native 2x or 4x output.
There is no CPU inference fallback. It keeps one decoded frame in the Python
loop; codec buffers, full-frame CUDA tensors and model allocations still exist.
Output is H.264/yuv420p in Matroska, maximum 128 MiB. Encoding uses CPU libx264;
the CUDA-only requirement applies to model inference. Color/HDR metadata and
lossless video fidelity are not promised; HDR acceptance remains unimplemented.

VFR frame presentation timestamps and durations are retained as exact integer
milliseconds; unsupported sub-millisecond timing, nonpositive durations,
overlaps, excessive timelines, extra streams and unsupported audio are rejected.
The completed output is decoded again and every timestamp/duration is compared
to the input. Audio packet payloads and rational PTS/DTS/durations are hashed
before and after stream-copy using explicit packet-length framing; packet count,
PCM codec, sample rate and channel count must also match. Output video must be
H.264/yuv420p. Nonpositive audio durations, negative/out-of-range timestamps and
PCM decode/presentation timestamp differences are rejected. Any rounding,
frame loss, repacketization or timing difference fails before output release.
This deliberately narrow fail-closed policy may reject valid media, including
files whose decoder does not expose frame durations. Audio is never synthesized,
resampled or silently dropped. The separate experiment passed real PyAV muxing
and CUDA media fixtures on four 32-by-32 VFR frames, both with non-silent PCM
and without an audio stream. This does not establish general media acceptance,
color/HDR preservation or hard GPU resource isolation. The unit tests alone
still provide no functional preservation evidence.

The Python source is for a future **isolated Linux container experiment only**.
It is not a security boundary by itself. Before a Relay launcher is added, it must
enforce immutable local image IDs, no pull/network/host mounts, a read-only root,
non-root UID 10001, dropped capabilities, no-new-privileges, bounded RAM/CPU/PIDs,
bounded tmpfs (input and output coexist), bounded stdout/stderr, backpressure,
an absolute wall timeout, cancellation and independently confirmed container
removal. The source sets file-size/core limits, but cannot enforce those other
limits. Do not run it as a host media parser. Environment and UID checks merely
prevent accidental execution and do not prove isolation.

Docker GPU passthrough does not establish hard per-job VRAM or GPU-time quotas.
The future launcher must establish and independently exercise an enforceable
capacity policy, GPU-OOM/abort/timeout cleanup, hostile-media boundaries, and
real audio/VFR fixtures at both scales. Until those gates pass and an independent
review explicitly accepts the actual implementation, the host entry point must
remain disabled. A configuration flag or operator assertion cannot unlock it.

Run `node test/upscale-sandbox.test.js` and
`python sandbox/upscale/test_upscale.py`. These test disabled behavior, bounded
staging and exact rational timing/audio-signature helpers without Torch, PyAV,
FFmpeg, Docker or a GPU. They do not test actual video transcoding.

# Remotion NVIDIA ANGLE hardware acceptance: failed closed

WIN11AL, 2026-11-30 00:37–00:38 CET (2026-11-29 23:37–23:38 UTC).
The existing hardware-only runner was exercised without changing the running
Relay, its API/configuration or its unavailable operational status. This run
does not establish a usable NVIDIA ANGLE graphics path in the tested container.

`node scripts/remotion-gpu-acceptance.js` builds a separate minimal-context
test image from the existing development image source, substitutes the official
Node digest below and adds FFmpeg for independent output verification. Only
the recorded final SHA256 image ID is used for the containers. Dependencies
are the existing lock-pinned Remotion 4.0.547 and React 19.2.0; npm lifecycle
scripts are disabled. No host bind mounts, host credentials, published ports,
capabilities or network interfaces beyond loopback are granted.

```text
Base: docker.io/library/node@sha256:e0e989b967dacc279681ed81774b2ce9eeebbb0efb8e0c427573235bebf1eda1
Test image: sha256:18ef629d5abc7ad0c514c5a4be0aacbc16bbfb1d47f799a446b9468b9ac9d01e
Chromium: 156.0.8078.114, Debian bookworm
NVIDIA device: GeForce RTX 3060
NVIDIA driver: 617.14
```

Runtime is Docker Desktop 4.95.0, Engine 29.8.2, Linux amd64,
WSL2 kernel 6.6.87.2-microsoft-standard-WSL2. The diagnostic container used
`--gpus device=0`, `--network none`, user 10001:10001, read-only root,
cap-drop ALL, no-new-privileges, bounded CPU/RAM/swap/PIDs/tmpfs and no explicit
mounts. NVIDIA driver/runtime injection remains part of the GPU boundary.
The parallel Upscale test had completed and cleaned up before these GPU phases;
there was no overlapping GPU test.

| Actual test | Result |
| --- | --- |
| Existing `createRemotionSandbox().probeGpu()` and immutable `gpu.cjs` | Refused hardware acceptance; container exited 1; termination confirmed |
| `angle-egl` | CDP reported `ANGLE (Mesa/X.org, llvmpipe (LLVM 15.0.6 256 bits), OpenGL ES 3.2 Mesa 22.3.6)`, which is software rendering |
| Effective angle-egl command line | Included `--use-gl=angle`, `--use-angle=gl-egl`, `--disable-software-rasterizer` |
| Plain `angle` diagnostic | WebGL `disabled_off`, no GL renderer, hardware guard rejected |
| Explicit `swangle` control | Real SwiftShader renderer observed; same hardware guard rejected with `hardware-webgl-required` |
| Existing offline render harness | Attempted fixed 128×128, 30 fps, 30-frame WebGL2 canvas composition; installation succeeded, render rejected before accepting software GPU |
| Render output | Zero bytes; no MP4 artifact to verify |
| Independent output verification | Not run because no artifact existed; not claimed successful |
| Cleanup | All exact test container names absent, all Docker CLI closes confirmed, no uncertain daemon mutation, own image tag removed and absence verified |

The container's successful nvidia-smi query proves device/driver visibility for
that utility; it does not prove Chromium hardware WebGL/EGL support. The browser
reported an enabled WebGL feature for angle-egl, but its renderer was llvmpipe,
demonstrating why feature status or ANGLE wording alone is insufficient. The
existing NVIDIA/software checks correctly refused this result. Flags alone
also did not prevent selection of Mesa software rendering.

The 1-second fixture uses an actual WebGL2 canvas, changes its clear colour
on every frame and requires a non-caveat WebGL2 context. The render attempt
did not produce that video; this is a failed hardware acceptance, not a claim
that one second was rendered. If a future run produces bytes, a separate clean
networkless verifier must fully decode them with FFmpeg and check H.264,
yuv420p, 128×128, exactly 30 decoded frames at 30 fps and 1-second duration via
FFprobe before the script accepts hardware rendering.

`remotion-gpu-acceptance.json` contains runtime versions, source hashes,
immutable image ID, exact CLI arguments, observed browser flags, CDP device and
feature data, exit statuses and cleanup. The own test image tag is removed with
`--no-prune`, never by ID or force; pinned base, other tags and shared build
cache remain. An uncached rebuild can pick up newer Debian packages and must
be treated as a new image requiring a fresh acceptance run.

Run `node test/remotion-gpu-acceptance.test.js` for the targeted metadata and
software-rejection evidence regressions. Hardware checks require the live
Docker/NVIDIA environment and coordination with other GPU jobs.

The concrete blocker is the missing NVIDIA-backed ANGLE renderer in this exact
Docker/Chromium/WSL2 configuration. This evidence does not prove that all WSL2
graphics configurations are impossible. No extra host graphics-library mounts,
privileges, software fallback or native-host execution were introduced to
bypass the failed boundary. The deployment gate remains closed.

Remotion documents angle-egl for Linux/GPU use and distinguishes software
swangle in its [GL options](https://www.remotion.dev/docs/gl-options); explicit
browser selection uses the documented [openBrowser API](https://www.remotion.dev/docs/renderer/open-browser).

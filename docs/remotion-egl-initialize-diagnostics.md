# Local D3D12 EGL initialization diagnostics

This change extends only the existing, explicitly enabled D3D12 operator
fixture. Default Relay startup still launches no probe. It does not expose a
client-selected command, path, graphics setting or job, and does not change any
public rendering or serving gate. Build48 included this diagnostic and ran it
once through the shared Relay GPU queue on 2026-12-01.

Build45's queue-bound diagnostic reported a failed EGL initialization, not an
identified cause. Its worker did not retain `eglGetError`, and matching file
hashes or a visible character device did not prove that native libraries could
be loaded or that `/dev/dxg` could be opened. Capacity measured by NVIDIA-SMI
was a point-in-time admission observation, not graphics acceptance or GPU
memory isolation.

## Build48 result

The probe returned `hardware_unavailable` with confirmed termination. Mesa's
`eglInitialize` returned false and `eglGetError` returned `not_initialized`.
The device check opened `/dev/dxg`; all eight direct EGL, Gallium and WSL
library checks returned `loaded`. Chromium reported CDP unavailable, both
WebGL contexts unavailable, and WebGL disabled. Relay returned to normal mode
with the one-shot probe disabled. These categories narrow the observed failure
but do not establish its cause or approve hardware rendering.

## Fixed observations

The original surfaceless EGL call remains in the same worker, with the same
device, sandbox and pinned driver image. Immediately after `eglInitialize`
returns false, the same Python thread calls `eglGetError` once. The result is
reduced to `not_initialized`, `bad_access`, `bad_alloc`, `bad_display`,
`bad_match`, `bad_parameter`, `other`, `success_unexpected`, or `unavailable`.
An exception calling `eglInitialize` is `call_exception`; a successful call is
`ok`. EGL error categories are not root-cause diagnoses. In particular,
`not_initialized` is a broad EGL failure, and `bad_access` does not identify a
specific device or permission. [Khronos EGL 1.5 specification](https://registry.khronos.org/EGL/specs/eglspec.1.5.pdf#page=23)

Only when the original EGL initialization reports failure, the same existing
GPU-queue worker runs nine fixed, sequential Python children: an `O_RDWR` open
and close of `/dev/dxg`, and separate `RTLD_NOW | RTLD_LOCAL` loads for the
fixed EGL dispatcher, Mesa EGL, swrast and D3D12 DRI modules, DXCore, D3D12,
D3D12Core and the pinned NVIDIA WSL driver library. Each child has a three
second timeout, a 1 KiB output limit and `SIGKILL` on timeout. No host paths or
executables are caller-selectable. The child processes inherit the existing
worker's UID, cgroup, device and network isolation; there is no new GPU job or
additional container. The additional checks occur only within that existing
opt-in fixture and its shared JobManager GPU reservation.

`dxg` returns `opened`, `denied`, `missing` or `error`; an open and close do
not prove successful device IOCTLs or hardware rendering. Library outcomes are
`loaded`, `denied`, `missing_symbol`, `abi_mismatch`,
`missing_or_dependency` or `error`. `missing_or_dependency` cannot distinguish
the named object from one of its transitive dependencies. A separate direct
`dlopen` of a Mesa DRI module may differ from its normal loader context; a
failure is a diagnostic hint, not proof that the normal Mesa load must fail.
`timeout`, `process_error` and `invalid` describe the child observation, never
success. Only a complete, allowlisted nine-entry result is projected. Raw
stderr, native error text, library paths and driver strings do not cross the
diagnostic boundary.

The checks are separate children so their dynamic loads do not pre-populate the
EGL process and change its original result. A successful child load does not
prove that EGL selected that library, created a D3D12 screen or accessed the
expected adapter. Mesa's surfaceless initialization first probes devices and can
use a non-DRM swrast loader path; Gallium may then select the D3D12 backend.
The adapter name is a selection request, not proof of the selected renderer.
[Mesa 22.3.6 surfaceless implementation](https://raw.githubusercontent.com/chaotic-cx/mesa-mirror/mesa-22.3.6/src/egl/drivers/dri2/platform_surfaceless.c),
[Mesa D3D12 adapter selection](https://docs.mesa3d.org/drivers/d3d12.html)

Microsoft's general WSLg container guidance exposes `/dev/dxg`, `/usr/lib/wsl`
and the WSL library search path. This fixture intentionally copies only four
content-pinned WSL libraries into an immutable image and does not mount the
whole host tree or a GUI socket. A missing dependency remains a hypothesis
until a bounded result identifies the affected check. Changing the snapshot,
adding host mounts or changing drivers requires its own safety review and new
pins; none is performed by this change.
[Microsoft WSLg container guidance](https://github.com/microsoft/wslg/blob/main/samples/container/Containers.md#containerized-applications-access-to-the-vgpu)

## Acceptance and rollout boundary

These observations remain diagnostic even when all checks pass. The original
hardware gate still requires the expected NVIDIA D3D12 renderer in Chromium
CDP, WebGL and WebGL2, enabled features, correct flags, successful pixel
readback, frame checks, independent CPU video verification and confirmed
cleanup. The local same-user log is trusted for this diagnostic and is not a
cryptographic PID- or NVIDIA-hardware attestation. A separate independent
review and evidence are required before any hardware or public-serving claim.

Both worker files are independently source-pinned. Packages must include
`probe.cjs` and `egl-diagnostic-primitives.cjs`, verify both packed source pins,
and receive fresh package/manifest hashes. Restart-receipt
consumers must be updated and independently reviewed to preserve the new
allowlisted `egl.initialize` and `egl.checks` fields; the earlier Build45
restart parser deliberately rejects unknown fields. No old receipt should be
rewritten. The worker's overall container timeout and queue quarantine remain
authoritative: subprocess timeout is not proof of safe cleanup if the worker,
Docker CLI or daemon does not terminate.

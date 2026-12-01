# Local Remotion D3D12 experiment

This Windows Docker Desktop diagnostic runs a fixed 128×128, 1-second Remotion WebGL2 fixture. The retained [immutable development image](remotion-operator-probe-image.json) contains Chromium 156, Mesa 22.3.6, Remotion 4.0.547 and independent FFmpeg/FFprobe executables. The script uses the recorded SHA256 image ID and Docker's `--pull never`. It has no Relay API entry point or user project input.

Mesa's surfaceless EGL normally looks for a DRM render node. On WSL2 it can use Mesa's generic surfaceless winsys with the D3D12 Gallium driver, which creates a DXCore screen and reaches the virtual GPU over `/dev/dxg`. `GALLIUM_DRIVER=d3d12` selects that driver explicitly. `MESA_D3D12_DEFAULT_ADAPTER_NAME` requests the RTX 3060. NVIDIA utility or CUDA visibility does not establish this graphics path. [Mesa 22.3.6 surfaceless loader](https://github.com/chaotic-cx/mesa-mirror/blob/mesa-22.3.6/src/egl/drivers/dri2/platform_surfaceless.c), [Mesa 22.3.6 driver selector](https://github.com/chaotic-cx/mesa-mirror/blob/mesa-22.3.6/src/gallium/auxiliary/target-helpers/sw_helper.h), [Microsoft WSLg container documentation](https://github.com/microsoft/wslg/blob/main/samples/container/Containers.md#containerized-applications-access-to-the-vgpu)

The GPU worker grants read/write access to the single `/dev/dxg` device. CPU-only preparation reads four canonical fixed WSL library paths with content pins. The paths are `libd3d12.so`, `libd3d12core.so` and `libdxcore.so` under `/usr/lib/wsl/lib`, plus the specific `libnvwgf2umx.so` under the NVIDIA WSL driver directory. Docker copies only the digest-verified bytes into the writable filesystem of a staging container based on the pinned image. The staging container stays in the `created` state throughout, with network `none`, no devices and no host mounts. Before and after `docker cp`, the script checks and records those settings and the unset start timestamp. It then commits the new local image and verifies the files in a separate CPU-only worker with a read-only filesystem. The image stays local under its generated tag for review. The hardware invocation requires that reviewed final image ID in source. A driver or WSL update may invalidate the pins and requires a new review. The report records the worker and driver digests and both image IDs.

This boundary exposes host GPU driver IOCTLs and shared GPU resources. The container's pinned Remotion browser launcher uses Chromium `--no-sandbox`, so Docker and WSL are the process isolation for this owned fixture. This configuration does not qualify as isolation for arbitrary uploads.

CPU-only preparation completed on 2026-11-30 at 17:33 UTC on Docker Engine 29.8.2. The staging and verification containers are absent and the maintenance lock was released. The reviewed pin must match the local image ID below. At the time of CPU-only preparation, a Windows snapshot found one default-port listener and four candidate processes, so the Relay-offline prerequisite had yet to be met.

```text
Base image ID: sha256:90103e6dcd76f1540bc29df037e66cf28bdff97e2bd6556446a405b5dcbd60c3
Driver archive SHA256: fd985b04b35e6b07ca84b6e69b6730e5ca189892f50b4cb3ee3b455642cfc54d
Driver image ID: sha256:a466b32897ab54bdd3af50b0d962fdbbdfe5f0728ab8da096ed7dcf9b5ecfeb4
Local driver tag: relay-remotion-d3d12-234f028d-10e2-40ee-a91a-a1349683768c:drivers
Worker SHA256 at driver preparation (LF): f753355b016d455a9aced6950a9b076b382bb3401ca9e121f6ea707b348c3ea5
Current diagnostic worker SHA256 (LF): f874d6f2cd601f822d82e9cb5535f1af75ac301621c105e848d80f978e7317cd
```

Each container that executes a worker uses `runc`, network `none`, UID/GID 10001, a read-only root filesystem, Docker's default seccomp, no capabilities, no new privileges, private IPC and cgroups, and resource limits. The experiment does not attach an X11, Wayland, PulseAudio or Docker socket. It uses an empty Docker client configuration and does not mount a workspace, credentials, the full WSL directory or the Windows driver store. Create, inspect and start are separate operations. The script verifies actual container configuration before starting each worker, records bounded results, removes its exact test container names and confirms absence. The pinned base image remains available to the earlier operator diagnostic.

```powershell
node --test test/remotion-d3d12-experiment.test.js
node scripts/remotion-d3d12-experiment.js --cpu-only
node scripts/remotion-d3d12-experiment.js --driver-cpu-only
node scripts/remotion-d3d12-experiment.js --prepare-driver-image
node scripts/remotion-d3d12-experiment.js --hardware --confirm-relay-offline-and-gpu-maintenance
```

The CPU-only check confirms Chromium, the Mesa module and the verifier executables. The driver CPU check additionally inspects the exact pinned local driver image and verifies all four library digests in a device-free worker. The standalone hardware invocation requires an explicit maintenance confirmation and a fresh snapshot that finds Relay offline, no other active WSL distributions or GPU-enabled Docker workers, zero NVIDIA compute processes and zero reported utilization. The Docker check conservatively refuses foreign bind mounts and volumes because a name alone cannot establish the underlying device or socket exposure. The operator must keep Relay stopped and other GPU sessions out of service through teardown. These snapshots do not lock out independent software on Windows.

## Shared Relay queue

For an explicitly selected comparison, set
`AI_MODEL_RELAY_OPERATOR_REMOTION_GPU_PROBE_ONCE=d3d12-surfaceless` instead of
`d3d12`. This adds only `LIBGL_ALWAYS_SOFTWARE=1` to the GPU worker; the
existing `GALLIUM_DRIVER=d3d12` remains set. In Mesa 22.3.6 this selects the
surfaceless swrast loader path, while the explicit Gallium selection still
requests D3D12. Despite the variable's name, success requires the same NVIDIA
D3D12 renderer and pixel checks; software rendering remains rejected. This is
an unverified experiment, not evidence that the EGL failure is fixed. It uses
the same queue, device, isolation and pinned image, and does not change public
availability. The standard `d3d12` mode is unchanged.
The completed queue result and status/log include `mesa_surfaceless: true` for
this selected variant; this marker alone does not establish that the GPU worker
started or that rendering succeeded.

A separate local candidate adds Debian bookworm-backports Mesa 25.0.7 to the
existing pinned driver image. Its local image ID is
`sha256:f59aa065fbf60a931aa23d902c4270171cd34bd9a3436eb62173b12fef042465`.
A device-free, networkless container confirmed the Mesa packages, Chromium 156,
and the four original WSL driver hashes. The candidate requests no new host
mounts. Its `d3d12-mesa25` one-shot selector uses the same shared Relay GPU
queue and the same NVIDIA renderer, readback and output gates; `mesa25: true`
in a completed status identifies the selected image, not a successful GPU
run. No GPU test has yet established that the new Mesa works. The local build
recipe is `sandbox/remotion-d3d12/Dockerfile.mesa25`; rebuilding it can produce
a different image and requires a new reviewed ID before use.

On 2026-12-01 Build49 ran this variant once through the shared Relay GPU queue.
It returned `hardware_unavailable`, with termination confirmed. Mesa EGL again
failed at initialization with `not_initialized`; `/dev/dxg` opened and all
eight fixed library loads succeeded. Chromium reported no CDP renderer, neither
WebGL context was available, and pixel readback was unavailable. The probe did
not establish NVIDIA rendering or pass the hardware gate. The normal Build49
service was restored with video serving and all four existing image models
enabled; its completed-upload witness was verified.

The local one-shot startup flag `AI_MODEL_RELAY_OPERATOR_REMOTION_GPU_PROBE_ONCE=d3d12` selects this fixture on a supervised Windows Bridge launch. The listening loopback server grants a single-use authorization from inside its production JobManager GPU reservation. An active or queued Relay GPU job causes refusal before the fixture starts. The pinned driver image, pre-start container inspection, hardware renderer and readback checks, independent CPU decode, and cleanup confirmation apply.

Immediately before GPU start, the runner uses read-only NVIDIA-SMI measurements in a five-second admission window. Each query has up to three seconds for a fresh result. It requires the single expected RTX 3060 at index 0, at least 4096 MiB of reported free VRAM and at most 25% reported GPU utilization. After a valid but insufficient result, the runner waits one second and measures again if at least another second remains for the query. The reservation stays held during this wait. The first valid measurement that meets both thresholds allows the GPU worker to start. Persistent insufficient capacity reports `gpu_capacity_insufficient`. Missing, stale, malformed or ambiguous evidence ends the attempt with `gpu_capacity_unverified`. Each measurement represents a moment in time and VRAM availability can change during the run. [NVIDIA-SMI documentation](https://docs.nvidia.com/deploy/nvidia-smi/)

After a capacity check, the local operator status includes `capacity_check` with the number of attempted samples, the check duration capped at 6000 ms and a reason. The reason is one of `sufficient`, `insufficient`, `timeout`, `stale`, `nonzero`, `adapter`, `parse`, `unavailable` or `cancelled`. The detail contains no command output, memory readings, renderer strings or local identifiers.

After the GPU worker launch is attempted, `renderer_check` identifies the recorded worker, browser, render or verification stage. Each pre- or post-render browser observation records the last step reached and only categorical findings from steps that completed. Chromium's CDP GPU response precedes its command line check, opening a page and testing WebGL. A failure at an earlier step can leave WebGL and readback unobserved. The categories distinguish renderer families, unavailable contexts, feature status, the required flag check and pixel readback. The projection omits browser errors, command lines, addresses, renderer strings and pixel values. The probe still requires its original exact hardware checks and independent decode for success.

Before Chromium, the worker runs one fixed Mesa EGL diagnostic with a five-second timeout and bounded output. It uses the image's Python and EGL loader to attempt a surfaceless EGL 1×1 GLES3 pbuffer. It checks the renderer and reads back one pixel only for the expected NVIDIA D3D12 adapter. `renderer_check.egl` records the categorical stage, outcome, renderer family and readback status. The diagnostic uses the same device, pinned libraries, sandbox and queue reservation as Chromium. Chromium's separate acceptance checks remain authoritative for rendering.

The local status records `execution_scope: relay_queue_shared_gpu` and `host_exclusivity: unverified`. Other Docker workloads can stay active. The diagnostic only mutates its owned containers on the fixed local Docker Desktop daemon. Queued test containers request and verify a reduced Docker CPU weight of 128 and retain their 2-CPU limit. GPU scheduling remains under the platform scheduler's control. The diagnostic has no verified low GPU priority or GPU preemption. [Docker resource controls](https://docs.docker.com/engine/containers/resource_constraints)

GPU jobs admitted after the diagnostic starts wait for it to finish and for cleanup to be confirmed. The startup deadline is 360 seconds. Reaching it requests cancellation and can quarantine the lane if worker termination remains uncertain. An unconfirmed NVIDIA-SMI exit also quarantines the lane, even after container removal. Later GPU jobs then wait for supervised recovery. Unexpected container ownership prevents deletion. Cleanup checks the unique diagnostic label and removes by verified full container ID before confirming exact-name absence. See [Local Remotion hardware probe](remotion-operator-probe.md) for the status location.

The standalone and queue-bound hardware tests share an atomic maintenance lock in Windows CommonApplicationData, normally `C:\ProgramData\relay-remotion-d3d12-maintenance.lock`. Concurrent instances using this lock contend on one file across Windows users and sessions. The acquiring user owns the file and its private ACL. Successful teardown deletes the verified file through its original open handle. The marker remains when Docker CLI closure, daemon mutation, or artifact cleanup is unconfirmed. Before manually clearing it, inspect and resolve all containers and image tags with the prefix recorded in the marker, then confirm their absence. Existing objects at the shared path cause refusal.

Earlier harnesses used `%TEMP%\relay-remotion-d3d12-maintenance.lock`. End those harnesses and resolve retained markers in the Windows accounts that ran them before using the shared lock. The current process also checks its own legacy path. The file coordinates these diagnostics across sessions. Standalone hardware testing still requires the separate maintenance window.

The hardware test renders only if WebGL and WebGL2 each report the NVIDIA D3D12 renderer, CDP confirms the same backend and WebGL feature status, software-renderer opt-in is absent, and a WebGL2 pixel readback succeeds. The fixture checks the renderer on each frame. After render, the browser is checked again and a separate CPU-only worker fully decodes the H.264 file and checks center pixels in five decoded frames for the specified color variation. The resulting JSON includes the fixture digest, browser diagnostics and cleanup evidence. Hardware acceptance requires a validated decoded video and confirmed teardown. This experiment does not change the Relay deployment gate.

## Hardware attempt on 2026-11-30

Relay was stopped before the hardware attempt. The later maintenance snapshot passed the Relay-offline check and then rejected running Docker workloads with attached volumes or bind mounts, which the policy treats as possible indirect access paths. The GPU worker never started. Cleanup of the experiment’s containers was confirmed, and the attempt produced neither renderer evidence nor a fixture video. Hardware acceptance remains unverified.

The run report recorded these values.

| Field | Value |
| --- | --- |
| `containers_absent` | `true` |
| `driver_tag_disposition_verified` | `true` |
| `docker_cli_closed` | `true` |
| `daemon_mutations_confirmed` | `true` |
| `config_removed` | `true` |
| `maintenance_lock_released` | `true` |
| `hardware_acceptance` | `false` |

A later read-only Docker inventory on 2026-11-30 found the pinned driver image and 19 running containers with both bind mounts and volumes. None declared direct GPU devices or privileged mode. Their indirect GPU access could not be established from the inventory. Both CPU-only modes passed on Docker Engine 29.8.2, including verification of all four driver digests in a worker with no devices. The diagnostic confirmed container cleanup. At that point the queue-bound hardware fixture had yet to run.

## Queue-bound attempt on Build39

The Build39 Bridge recorded sufficient capacity after two checks, started the GPU worker and confirmed cleanup. Docker recorded worker exit code 0. The worker did not report acceptance, and the independent decoder did not run. The local status recorded `hardware_unavailable`. This build retained no worker failure stage, renderer strings or browser observations. The desired ANGLE/EGL and WSL D3D12 settings come from the pinned worker configuration. The actual renderer in that attempt remains unknown.

## Queue-bound attempt on Build40

The Build40 Bridge recorded sufficient capacity and confirmed cleanup. Chromium reached the end of the pre-render check. Its expected flags were present, but CDP reported no usable renderer. Neither WebGL context could be created and the pixel readback was unavailable. The probe returned `hardware_unavailable` before bundling or rendering.

Remotion accepts the native `egl` flag. Chromium's upstream Ozone headless factory allows EGLANGLE, so a flag change alone gives no basis to expect native EGL support in the packaged Chromium build. The separate Mesa EGL observation isolates the EGL/driver boundary without changing the existing Chromium configuration. [Remotion 4.0.547 browser source](https://raw.githubusercontent.com/remotion-dev/remotion/v4.0.547/packages/renderer/src/open-browser.ts), [Chromium headless factory](https://raw.githubusercontent.com/chromium/chromium/main/ui/ozone/platform/headless/headless_surface_factory.cc)

## Queue-bound one-shot diagnosis on Build45

On 2026-12-01 at 04:26:05 UTC, the installed Build45 Relay recorded
`hardware_unavailable` for one D3D12 startup probe in its shared GPU queue.
The reported probe duration was 22,638 ms and `termination_confirmed` was
`true`. The capacity check was `sufficient` after one sample in 95 ms.
Host exclusivity remained `unverified`.

| Observation | Recorded categories |
| --- | --- |
| Mesa EGL | Stage `initialize`, outcome `error` |
| Chromium | Stage `pre_render`, outcome `rejected`, browser check step `complete` |
| CDP and WebGL contexts | CDP `unavailable`. WebGL and WebGL2 both `context_unavailable` |
| Chromium feature status | WebGL `disabled`. WebGL2 `unavailable` |
| Chromium flags and readback | Flags `expected`, readback `unavailable` |

Build45 returned to normal mode with the one-shot probe disabled. The normal
launch began at 04:26:41 UTC. The readiness receipt confirmed service readiness
and verified the existing completed upload. It carried forward the same
categorical probe result and recorded `public_serving_evidence_asserted: false`.
The local log inspection found one matching probe event after the diagnostic
launch and no later probe event after the normal launch.

The protected receipt projects allowlisted categories from the local Relay
log. The log remains writable by the Windows user running the Relay, and the
launch-time and process checks support attribution within that trust boundary.
A process with write access under the same account could fabricate those
categories. The EGL failure's underlying cause remains unresolved. Remotion
hardware acceptance remains unverified, and the probe recorded
`publication_approved: false`.

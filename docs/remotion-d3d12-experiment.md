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
Worker SHA256 (LF): f753355b016d455a9aced6950a9b076b382bb3401ca9e121f6ea707b348c3ea5
```

Each container that executes a worker uses `runc`, network `none`, UID/GID 10001, a read-only root filesystem, Docker's default seccomp, no capabilities, no new privileges, private IPC and cgroups, and resource limits. The experiment does not attach an X11, Wayland, PulseAudio or Docker socket. It uses an empty Docker client configuration and does not mount a workspace, credentials, the full WSL directory or the Windows driver store. Create, inspect and start are separate operations. The script verifies actual container configuration before starting each worker, records bounded results, removes its exact test container names and confirms absence. The pinned base image remains available to the earlier operator diagnostic.

```powershell
node --test test/remotion-d3d12-experiment.test.js
node scripts/remotion-d3d12-experiment.js --cpu-only
node scripts/remotion-d3d12-experiment.js --prepare-driver-image
node scripts/remotion-d3d12-experiment.js --hardware --confirm-relay-offline-and-gpu-maintenance
```

The CPU-only check confirms Chromium, the Mesa module and the verifier executables. The hardware invocation requires an explicit maintenance confirmation and a fresh snapshot that finds Relay offline, no other active WSL distributions or GPU-enabled Docker workers, zero NVIDIA compute processes and zero reported utilization. The Docker check conservatively refuses foreign bind mounts and volumes because a name alone cannot establish the underlying device or socket exposure. The operator must keep Relay stopped and other GPU sessions out of service through teardown. These snapshots do not lock out independent software on Windows.

The local maintenance lock prevents overlapping harness instances and remains after unconfirmed Docker CLI closure, daemon mutation, or artifact cleanup. The current Windows user owns the lock file and its private ACL. Successful teardown deletes the verified file through its original open handle. Before manually clearing a retained lock, inspect and resolve all containers and image tags with the prefix recorded in `%TEMP%\relay-remotion-d3d12-maintenance.lock`, then confirm their absence. The harness leaves every pre-existing object at that path untouched.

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

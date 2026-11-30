# Local Remotion hardware probe

The Relay server can make one operator-authorized WebGL hardware probe when
its loopback listener starts. Ordinary startup leaves it disabled.
`AI_MODEL_RELAY_OPERATOR_REMOTION_GPU_PROBE_ONCE=1` enables the attempt for a
direct server launch. When launching the tray app with the flag, the first
successfully spawned Bridge child receives it, and later uses of **Restart
bridge** in that tray session leave the probe disabled. Keep the flag scoped to
the supervised launch so a new app or server process starts with a clean
environment. Existing local
`AI_MODEL_RELAY_REMOTION_DOCKER` and `AI_MODEL_RELAY_REMOTION_IMAGE` settings
identify the trusted Docker CLI and the single source-pinned test image.
The image must already exist on the local Docker engine with the exact approved
ID in the [CPU-only image receipt](remotion-operator-probe-image.json).

The `=1` mode runs the immutable image's hardware-only WebGL check in the
production JobManager GPU lane. The check requires NVIDIA-backed ANGLE,
WebGL 1 and 2, and successful pixel readback. It accepts zero inputs and produces
zero media artifacts. The public rendering gate remains closed regardless of
the outcome. A separate approval is needed before attempting a real GPU run.

For a supervised Windows Bridge launch, `=d3d12` selects the separately
pinned [D3D12 fixture](remotion-d3d12-experiment.md) in the same GPU lane. That
fixture renders synthetic video and independently decodes it in a CPU worker.
Media stays private to the probe. D3D12 admits only the pinned local image pair
and measures available VRAM and utilization before allowing Chromium to start.
If a valid sample shows insufficient capacity, the probe can recheck at
one-second intervals within a five-second window while holding its queue slot.
Each retry requires at least one second of remaining measurement time.
The capacity outcomes are `gpu_capacity_unverified` and
`gpu_capacity_insufficient`. Its status records the shared Relay GPU queue and
unverified host exclusivity. The separate standalone hardware test still
requires an offline maintenance window.

An active or queued GPU job causes immediate refusal. A saturated CPU queue
can delay an admitted probe until its deadline, 120 seconds for `=1` and 360
seconds for `=d3d12`. GPU jobs admitted after the D3D12 probe starts wait for
its termination and confirmed cleanup. The probe has no verified low GPU
priority or GPU preemption. Timeout or shutdown can cancel only the operator
job. Docker configuration is inspected before
execution. The runner verifies container exit and exact-name absence, and
requires confirmed Docker CLI closure. An uncertain mutation or missing
termination evidence quarantines the GPU reservation in the running Relay.
An application restart cannot establish safety after quarantine.

The result is available locally from the in-process
`server.operatorRemotionProbeStatus()` accessor and the
`Operator Remotion hardware probe.` entry in Relay's `logs/server.log` under
its configured state directory. Evidence includes the fixed probe name,
outcome, elapsed milliseconds, a termination flag and the closed publication
flag. The projection uses allowlisted outcomes and omits Docker output,
hardware strings, paths, image/container IDs, configuration and credentials.
After a D3D12 capacity check it also includes the allowlisted reason, sample
count and duration capped at 6000 milliseconds under `capacity_check`.
After a D3D12 GPU worker launch attempt, `renderer_check` describes the worker
stage and the browser steps reached, with fixed categories for CDP and WebGL
findings. Its `egl` detail records the independent, diagnostic-only Mesa EGL
context attempt that runs before Chromium in the same worker.

The [candidate build script](../scripts/prepare-remotion-operator-probe-image.js)
uses a pinned official Node base and an enumerated build context. The recorded
CPU-only check compared source hashes inside the image and checked its
network/device isolation and exact container removal without requesting a GPU.
The exact candidate image remains local under its dedicated tag for independent
review. A rebuild that yields another image ID needs its own reviewed receipt
and pin. No GPU probe, live deployment or Relay restart was performed for this
change.

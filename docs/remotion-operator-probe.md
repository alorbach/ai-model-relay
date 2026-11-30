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

The probe runs the immutable image's hardware-only WebGL check in the
production JobManager GPU lane. The check requires NVIDIA-backed ANGLE,
WebGL 1 and 2, and successful pixel readback. It accepts zero inputs and produces
zero media artifacts. The public rendering gate remains closed regardless of
the outcome. A separate approval is needed before attempting a real GPU run.

An active or queued GPU job causes immediate refusal. A saturated CPU queue
can delay an admitted probe until its 120-second deadline. Timeout or shutdown
can cancel only the operator job. Docker configuration is inspected before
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

The [candidate build script](../scripts/prepare-remotion-operator-probe-image.js)
uses a pinned official Node base and an enumerated build context. The recorded
CPU-only check compared source hashes inside the image and checked its
network/device isolation and exact container removal without requesting a GPU.
The exact candidate image remains local under its dedicated tag for independent
review. A rebuild that yields another image ID needs its own reviewed receipt
and pin. No GPU probe, live deployment or Relay restart was performed for this
change.

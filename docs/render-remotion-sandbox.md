# Remotion sandbox: disabled development scaffold

The requested registry-restricted installation stage is **not implemented**.
There is no public Remotion render route. `createRemotionSandbox().availability()`
always reports `operational: false`; `runStream()` always refuses work with
`remotion_registry_installation_unavailable`, even after a successful GPU probe.
This is an intermediate implementation, not an operational backend.

## Implemented boundary

`src/render-remotion-sandbox.js` runs only an operator-selected absolute Docker
executable against its fixed local socket and an immutable local SHA256 image ID.
It never evaluates uploaded JavaScript on the host. Containers use a non-root
user, read-only root, no capabilities, no new privileges, bounded CPU/RAM/PIDs,
bounded stdin/stdout/stderr, and a private tmpfs. They have no explicit host bind
mounts, user-configured volumes, published ports or inherited credentials.
`--network none` removes external interfaces and egress; container loopback
remains available for Remotion's local bundle server. The NVIDIA runtime injects
driver libraries and GPU devices independently of explicit mount flags. Those
host driver/kernel interfaces remain part of the attack surface and do not form
a VM boundary. Removal
must be confirmed by Docker before releasing the runner's single reservation.
Unconfirmed container removal or unconfirmed CLI process exit quarantines the runner. Process close
also starts a bounded stream-drain deadline; a private artifact writer that
never acknowledges a write is destroyed, triggers quarantine, and cannot delay
daemon cleanup indefinitely. Cancellation/timeout waits at most a separate
bounded grace period for CLI close and stream completion. Docker limits do not
isolate GPU VRAM.

`sandbox/remotion/project_zip.py` validates the complete bounded ZIP inventory
before extracting inside the container. It rejects traversal, absolute/drive
paths, links/devices, encrypted/unsupported members, duplicate/case-colliding
paths, credential/config files, existing node_modules and excessive file counts
or expanded sizes. The ZIP is at most 64 MiB, expanded data 256 MiB, one member
64 MiB, and entries 2048. Required root files are `package.json`,
`package-lock.json` (v3), and `src/index.tsx`; assets may live under `public/`.

The development bootstrap requires the exact SHA256 of the image's trusted
package lock. That immutable image cache is copied into this job's private tmpfs,
then `npm ci --offline --ignore-scripts --no-audit --no-fund` runs without npmrc
files or credentials. Dependencies must resolve to HTTPS registry.npmjs.org
tarballs with SHA512 integrity. Cache contents cannot cross job/owner writes.
Unknown lock hashes fail closed; adding dependencies requires an operator image
rebuild. The cache identity is the lock bytes plus the selected immutable image.

**Offline installation does not satisfy the requested registry-enabled install
phase.** It exists only as `runOfflineDevelopmentStream()` for controlled future
smoke validation. Do not wire that method into HTTP as a workaround.

## Hardware verification

`probeGpu()` starts a separate networkless container containing only trusted
image code. It opens Chromium through Remotion with `gl: 'angle-egl'`, disables
software rasterization and removes the unsafe SwiftShader opt-in. The probe
requires an enabled WebGL feature status, real WebGL and WebGL2 contexts,
successful pixel readback, and an unmasked ANGLE/NVIDIA renderer string. It
rejects known software renderer names and masked/unknown renderer evidence.
The development render opens and verifies its browser before bundling a project,
reuses it for composition selection and rendering, then verifies again.

The probe result is time-stamped historical evidence, not continuous readiness.
Real Docker/Chromium/GPU acceptance was attempted on WIN11AL on 2026-11-30:
NVIDIA RTX 3060 was visible to nvidia-smi, but angle-egl selected Mesa llvmpipe
software rendering, and plain angle exposed no enabled WebGL. The strict probe
and attempted 1-second composition failed closed and emitted no artifact.
An explicit swangle diagnostic selected SwiftShader and was rejected by the
same hardware guard. See `remotion-gpu-acceptance.md` and its JSON evidence for
image/browser versions, exact flags, commands, cleanup and limitations.
Chromium flags or a GPU string alone are not an acceptance test. The required
Remotion browser APIs were checked against pinned `@remotion/renderer` 4.0.547.
The browser connection/newPage APIs used for the actual GPU test are internal
Remotion APIs and must be rechecked when upgrading that pinned dependency.
The development Dockerfile's default base and Debian Chromium package remain
unversioned. The acceptance harness replaces the base with an official digest
and runs only the recorded final immutable image ID. Later uncached builds may
resolve newer Debian packages; any changed final image requires fresh tests.

References: [Remotion GL options](https://www.remotion.dev/docs/gl-options),
[openBrowser and Chromium flags](https://www.remotion.dev/docs/renderer/open-browser),
[selectComposition](https://www.remotion.dev/docs/renderer/select-composition).

## Future integration contract

Payload fields are `upload_id` (UUID v4), `composition_id`, JSON-object `props`
(16 KiB, depth 16, 4096 nodes), `codec` (`h264`), `concurrency` (1 to operator cap,
default cap 2, maximum 4), `width`, `height`, `fps` and `frames`. Defaults are
1920×1080, 30 fps, 300 frames. Bounds are even dimensions 64–3840, at most
8,294,400 pixels, fps 1–60 and frames 1–3600. The selected composition must match
these dimensions, frame count and fps exactly, enabling independent verification.
The entrypoint is fixed to `src/index.tsx`; clients cannot select executables,
Chrome flags, registry URLs, host paths, or bundler/Remotion configuration files.

The runner consumes an already owner-validated ZIP Readable and writes opaque
MP4 bytes into a private, bounded caller-provided Writable. It neither ends that
Writable nor publishes artifacts. Exit zero and plausible media size do not
prove media validity: project code can forge stdout. A future route must use
the shared JobManager GPU lane, owner-bound uploads/artifacts, admission and
idempotency controls, independent clean-container full video decoding against
the expected metadata, and publication only after verified termination. Never
publish this runner's bytes directly. All source execution remains untrusted.

## Remaining work and validation

The next required component is a separate installation phase with technically
enforced registry-only egress: for example an isolated Docker internal network
and a trusted fixed-destination registry proxy, followed by a fresh
`--network none` rendering stage. A proxy environment variable or lockfile
allowlist alone is insufficient. The installer must disable project lifecycle
scripts, receive no secrets or explicit host bind mounts, bound downloads/cache size, and
retain exact lock/image cache ownership across concurrent requests. It must
prove cleanup before releasing resources. The current runner does not implement
or claim that component.

After implementation, add HTTP integration and test actual hardware WebGL
rendering, software-renderer rejection, dependency fetch/cache miss/hit/isolation,
registry bypass attempts, hostile ZIPs, output forgery, timeout/cancellation and
daemon cleanup failure. Only then enable operational availability. No running
Relay configuration, public API, or service is changed by this scaffold.

Current isolated checks:

```powershell
node test/remotion-sandbox.test.js
python -B test/remotion-project.test.py
```

The Node suite covers payload/props bounds, software GPU evidence rejection,
daemon lifecycle and quarantine, cancellation/timeout, a CLI that never confirms
exit despite successful container removal, a permanently blocked artifact writer,
concurrency exclusion,
and the invariant that a successful mocked GPU probe cannot enable rendering.
The Python suite covers ZIP paths, links, collisions, dependency sources and
entry limits. These tests do not establish real GPU support or media validity.

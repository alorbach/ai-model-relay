# Remotion sandbox: disabled development scaffold

The registry installation, regular-file project transfer and fresh offline
renderer now have an experimental integration. The Unix-socket transport passed
the CPU direct-egress/installation/cleanup subset documented in
`remotion-unix-socket-acceptance.md`. Full controlled TLS/DNS/redirect/recovery
acceptance remains incomplete, and hardware WebGL acceptance is still
unsuccessful, and independent media verification is missing. All public
availability therefore remains `operational: false`; no configuration or HTTP
field enables rendering. This is an intermediate implementation.

`src/render-remotion-routes.js` provides paired-token/canonical-Origin protected
`GET /v1/relay/jobs/render/remotion/capabilities`. The corresponding POST returns
503 `remotion_acceptance_required` without consuming an unactionable project
body. Query tokens and Authorization alternatives are rejected. There are no
publicly admitted Remotion jobs, artifact downloads or restart-recovery claims.
OPTIONS needs no token but requires a canonical already-paired Origin; allowed
methods are limited to POST on the submission path and GET on capabilities,
plus OPTIONS, and headers to Content-Type/X-Alorbach-Bridge-Token. Unsupported
methods, headers and nonempty preflight bodies are rejected. Shutdown waits for
worker cleanup and rejects with `REMOTION_SHUTDOWN_UNCONFIRMED` if any worker
termination or renderer/installer quarantine remains unconfirmed.
`src/server.js` registers the module with its shared production JobManager.
The normal Node `server.close(callback)` callback and `close` event confirm only
HTTP listener/connection closure; they do not establish worker termination or
storage-lock release. Await `server.waitForCleanup()` after a bare close to
observe the retained asynchronous cleanup result. This additive method starts
or joins render-worker/storage cleanup without closing the HTTP listener.
`prepareShutdown()` also closes HTTP admission/connections, and
`closeRenderUploads()` remains a Promise-based cleanup entrypoint. All three
return the same idempotent worker/storage cleanup promise. Every worker closer
is awaited; failures reject and remain observable even after a bare close.
The server records cleanup failures and retains upload-store locks when worker
termination is unconfirmed. No running service is changed by editing this code.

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

The older offline development bootstrap requires the exact SHA256 of the image's trusted
package lock. That immutable image cache is copied into this job's private tmpfs,
then `npm ci --offline --ignore-scripts --no-audit --no-fund` runs without npmrc
files or credentials. Dependencies must resolve to HTTPS registry.npmjs.org
tarballs with SHA512 integrity. Cache contents cannot cross job/owner writes.
Unknown lock hashes fail closed; adding dependencies requires an operator image
rebuild. The cache identity is the lock bytes plus the selected immutable image.

**Offline installation does not satisfy the requested registry-enabled install
phase.** It exists only as `runOfflineDevelopmentStream()` for controlled future
smoke validation. Do not wire that method into HTTP as a workaround.

The new registry pipeline uses `transport: 'unix'` in
`src/remotion-registry-sandbox.js`. The installer runs with `--network none`,
`--runtime runc`, no GPU, and a read-only, uniquely generated Docker-volume
mount containing only the fixed registry socket. A trusted Python bridge binds
loopback 127.0.0.1:8080 and forwards to that one socket. The separate gateway
container owns the writable socket volume and a single external bridge
interface; its HTTP server listens only on the Unix socket. It uses the
existing fixed-origin TLS downloader, strict validated tarball path allowlist,
request/header/size/time bounds and no upstream redirects. It receives no
project bytes, scripts, tokens or credentials. No host bind mount, published
port, Docker socket, arbitrary proxy destination or general CONNECT is used.

`prepareRemotionProject()` derives paths and the original lock SHA256 from
`{package_json, package_lock}` text supplied by the trusted coordinator. The
installer independently hashes its actual extracted ZIP lock and rejects a
mismatch before running npm. npm receives a fresh private cache directory named
by that source hash; caches are ephemeral and not shared between owners/jobs.
There is no persistent cache-hit or restart-recovery implementation. Lifecycle
scripts remain disabled for root projects and dependencies. Packages requiring
install/postinstall/native-download scripts are unsupported until the separate
restrictive execution environment has passed real acceptance; accepted user
intent for such scripts does not constitute that evidence.

Installed files cross bounded streams without host extraction. The importer
accepts only regular-file records, rejects links/collisions/traversal, and bounds
files, bytes and directories. It requires a complete footer and EOF before
starting Node/Chromium. `src/remotion-development-pipeline.js` authorizes that
EOF only after installer, gateway and socket-volume cleanup is confirmed. The
fresh renderer has no socket volume and uses `--network none`. Failure cancels
both stages, and any missing termination confirmation propagates as unsafe.

Internal development callers can insert a separate CPU-only npm rebuild stage
after confirmed installer cleanup. Its limited real-engine verification and
compatibility boundaries are documented in [Offline Remotion npm rebuild](remotion-lifecycle-sandbox.md).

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

The existing image already sets `NVIDIA_DRIVER_CAPABILITIES=graphics,utility,compute`.
NVIDIA documents `graphics` for OpenGL/Vulkan driver access and the default as
`compute,utility`; adding the already-present flag cannot establish a fix.
CUDA/nvidia-smi visibility is separate from Chromium EGL/WebGL support. NVIDIA's
WSL guide describes the Windows-host CUDA mapping and explicitly excludes
installing a Linux display driver inside WSL. No driver install, runtime change
or restart is performed here. References:
[driver capabilities](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/docker-specialized.html),
[CUDA on WSL](https://docs.nvidia.com/cuda/wsl-user-guide/index.html).

The route module's local `enqueueGpuProbe({origin,token})` and
`enqueueDevelopmentRender(...)` require explicit development configuration and
reserve the **same supplied JobManager GPU lane** as other production workers.
HTTP never invokes these methods. Future targeted hardware acceptance must use
that owning manager, wait behind current GPU jobs, record exact image/browser,
ANGLE/NVIDIA feature status and pixel readback, and retain the software rejection
guard. A separate test process with its own manager does not reserve production
GPU capacity. No new real GPU experiment was run for the socket integration.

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

The new Unix-socket topology now has real CPU evidence for its read-only socket
connection, no external installer interfaces/routes, controlled host delivery,
TCP/UDP/DNS/metadata/IPv6 attempts, valid/invalid integrity, handoff and
cancel/timeout cleanup. The precise observations and limits are recorded in
`remotion-unix-socket-acceptance.md`. The previous bridge-based network report
does not validate this changed topology. Controlled TLS/DNS,
redirect and corrupt-package tests and successful real hardware WebGL are also
required. Independent clean-container full video decoding, private artifact
publication, HTTP admission/idempotency and owner-bound upload leases remain
future work. Development output explicitly has `content_verified: false` and
`publication_approved: false` and must never be published directly.

After implementation, add HTTP integration and test actual hardware WebGL
rendering, software-renderer rejection, dependency fetch/cache miss/hit/isolation,
registry bypass attempts, hostile ZIPs, output forgery, timeout/cancellation and
daemon cleanup failure. Only then enable operational availability. No running
Relay configuration, public API, or service is changed by this scaffold.

Current isolated checks:

```powershell
node test/remotion-sandbox.test.js
node test/remotion-registry.test.js
node test/remotion-registry-sandbox.test.js
node test/remotion-pipeline.test.js
node test/remotion-routes.test.js
python -B test/remotion-project.test.py
python -B test/remotion-registry.test.py
python -B test/remotion-transfer.test.py
```

The Node suite covers payload/props bounds, software GPU evidence rejection,
daemon lifecycle and quarantine, cancellation/timeout, a CLI that never confirms
exit despite successful container removal, a permanently blocked artifact writer,
concurrency exclusion,
and the invariant that a successful mocked GPU probe cannot enable rendering.
The Python suite covers ZIP paths, links, collisions, dependency sources and
entry limits. These tests do not establish real GPU support or media validity.

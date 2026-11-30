# Remotion Unix-socket CPU acceptance

The final real-engine CPU-only run on 2026-11-30 completed with exit code zero.
`remotion-unix-socket-acceptance.json` records commands, immutable image IDs,
source hashes, observations and cleanup. The public gate remains closed: this
validates a direct-egress subset, not complete registry/GPU/media acceptance.

The harness is `scripts/remotion-unix-socket-acceptance.js`; evidence/privacy
validator tests are `test/remotion-unix-socket-acceptance.test.js`. It builds a
snapshot of ten enumerated source files on the previously present official
Node digest and runs only final immutable gateway/installer IDs. It never
contacts Bot/Relay, requests a GPU, changes a service, grants packet-capture
privileges, or mounts a host directory/Docker socket. Projects are synthetic
fixtures using public `is-number@7.0.0` metadata and tarball.

## Observed boundary

The actual `createRegistryInstallerSandbox()` Unix transport was exercised.
Read-only probes ran inside its installer namespace while the production
bootstrap waited for ZIP stdin. Inspection confirmed runc, UID 10001,
read-only root, dropped capabilities, no-new-privileges, no device/GPU requests,
`NVIDIA_VISIBLE_DEVICES=void`, fixed resource limits and `--network none`.
Only the job-owned channel volume was mounted read-only. The gateway owned
the writable side and one normal bridge interface.

Before and after probes, kernel inventories showed only `lo`, an empty IPv4
routing table, IPv6 route entries only on `lo`, and unchanged namespace identity.
There were 32 TCP, 32 UDP and four DNS attempts covering controlled host,
private/public IPv4, metadata/link-local, Docker DNS/loopback and IPv6 targets.
External IPv4 attempts returned `ENETUNREACH`; IPv6 returned `EADDRNOTAVAIL`.
Loopback refusal or accepted loopback UDP without response is recorded
separately and is not itself called proof of blocking.

A controlled Windows TCP/UDP listener bound only to host loopback on allocated
high ports. Gateway positive controls through `host.docker.internal` succeeded
before and after installer probes for both protocols. No negative-probe delivery
appeared there. The combination of no external interfaces/routes, socket
outcomes and positively controlled host delivery supports the recorded
`direct_egress_subset_validated: true`. No raw packet capture or observation
at uncontrolled receivers is claimed.

The read-only Unix socket connection returned the allowed 3730-byte npm tarball
with its expected SHA-512. Wrong Host, absolute HTTPS URL, CONNECT,
redirect-shaped query, encoded path, POST and declared body were rejected.
Ingress rejection does not replace controlled upstream TLS/redirect/DNS tests.

## Installation and cleanup

| Case | Observed result | Wall time |
| --- | --- | --- |
| Valid lock/package | npm succeeds; 11072-byte regular-file handoff | 20.068 s |
| Wrong SHA-512 in ZIP lock | npm fails; zero handoff bytes | 12.643 s |
| Cancel while waiting for ZIP | cancelled; zero handoff bytes | 9.832 s |
| 10-second stage deadline | fails; zero handoff bytes | 15.069 s including cleanup |

A fresh CPU-only/no-network receiver imported eight files/10593 data bytes,
loaded the expected dependency and confirmed absence of the root lifecycle
sentinel. Lifecycle scripts stayed disabled. No Chromium/render job ran.

The first run found a cleanup defect: Docker attach clients were killed before
container removal. Resources were absent but daemon mutation completion was
uncertain. Its redacted `remotion-unix-socket-acceptance-initial.json` is retained
as failing evidence. The driver now removes/inventories installer and gateway
first, waits for regular CLI/stream completion, then removes/inventories the
channel volume. Missing close uses a bounded fallback and quarantines the lane.
Signal-interrupted mutating CLIs remain unsafe despite later empty inventory.
Late close plus an uncooperative Writable retains a separate final deadline.
Regression tests cover these cases, late creation and failed daemon cleanup.

The final run confirmed absence of every exact owned container/volume and new
image tag, every CLI close, and no interrupted daemon mutation. Tag removal used
`--no-prune`; the official base/shared image and build-cache layers were retained.
Earlier-run resources and unrelated services were not cleanup targets.

## Reproduction and limits

```powershell
node test/remotion-unix-socket-acceptance.test.js
node test/remotion-registry-sandbox.test.js
node scripts/remotion-unix-socket-acceptance.js
```

The real test requires local Docker Desktop Linux-engine access and the pinned
base already present; it does not pull a new base. The trusted installer build
may contact Debian repositories to install Python. Reports omit dynamic private
addresses, endpoint/MAC inventories and unused base filesystem details. Public
npm metadata, controlled loopback, generated resource names and image/source
hashes remain. Collected reports were privacy-sanitized after execution; the
production orchestrator hash still matches the exact final tested code. The
current harness also redacts before writing future reports.

Still missing: controlled invalid/expired/mismatched TLS certificates, upstream
redirect and DNS-rebinding/private-answer fixtures, daemon interruption/recovery,
successful hardware ANGLE/WebGL and independent complete-media validation.
Strict GPU rejection, disabled lifecycle scripts, `operational: false` and the
closed deployment gate remain unchanged.

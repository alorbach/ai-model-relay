# Real Docker registry network acceptance subset

Observed on WIN11AL, 2026-11-30 00:30 CET (2026-11-29 23:30 UTC).
The public Remotion lane remains disabled. Functional fixture checks completed;
network isolation remains **inconclusive**, not accepted. Previous wording that
classified all unsuccessful connections as "blocked" is withdrawn.

Reproduce with `node scripts/remotion-registry-network-acceptance.js` from the
repository root with access to the Docker Desktop Linux engine. The script
builds a minimal context containing only nine explicitly enumerated sandbox
source files; it does not send the workspace, credentials, host mounts or
Docker socket into a container. The machine-readable
`remotion-registry-network-acceptance.json` records exact Docker arguments,
observed exit codes/close events, image IDs, source hashes, network memberships,
forwarding controls, probes and cleanup inventory. It contains only synthetic
fixture data and public npm package metadata.
Exit code zero means that fixture/evidence collection and functional checks
completed; it does not mean that network isolation passed. The report always
keeps `network_isolation_validated: false` and the deployment gate closed.

Runtime: Docker Desktop 4.95.0 (242831), Engine 29.8.2, API 1.56,
Linux amd64, kernel 6.6.87.2-microsoft-standard-WSL2. The official
`docker.io/library/node:24-bookworm-slim` Linux amd64 digest was obtained using
`docker manifest inspect` and pinned as:

```text
docker.io/library/node@sha256:e0e989b967dacc279681ed81774b2ce9eeebbb0efb8e0c427573235bebf1eda1
gateway image: sha256:a555be34604284cd5227d06a950beabc1fa3058bf39fe1040e590a9f18575582
installer image: sha256:6699ac3b0d9f5001519c7290604e1eb8e295efe9e05e54aea418e39aab6d3f52
```

The derived images report Node 24.22.3. Resource/security flags match the
experimental lane: non-root, read-only root, all capabilities dropped,
no-new-privileges, no bind mounts, bounded tmpfs, CPU, memory/swap, PIDs,
file sizes and time. A unique internal bridge contains only installer and
gateway. Only the gateway joins the separate external bridge. A controlled
TCP/UDP listener fixture resides on that external bridge, and a fresh receiver
uses `--network none`. Trusted idle processes hold these namespaces while the
unchanged gateway/installer entrypoints are invoked using `docker exec`; this
permits probing the same namespaces before installation. This does not test
the full production orchestrator lifecycle or HTTP coordinator.

| Check | Observed result |
| --- | --- |
| Fixture readiness | All eight TCP/UDP binds to 0.0.0.0 at ports 53/80/443/19999 confirmed; all eight positive ACK controls from gateway succeeded both before and after negative probes |
| Installer direct TCP | 40 attempts: eight ECONNREFUSED outcomes (loopback/internal host gateway), 32 route/address errors; no established connections. Refusal does not prove isolation |
| Installer direct UDP | 40 attempts: eight datagram sends accepted without response, 32 route/address errors. Accepted sends without response are inconclusive |
| Installer DNS | Four resolution attempts failed through Docker embedded DNS 127.0.0.11, loopback, public DNS and external fixture; failed resolution does not prove absence of DNS traffic |
| Offline receiver | 40 TCP attempts: four refusals and 36 route/address errors. 40 UDP attempts: four accepted sends without response and 36 route/address errors. Four resolution failures; no isolation-pass inference |
| Controlled external listener | Zero completed TCP connection/datagram callbacks from negative probes; positive controls establish listener availability. This is delivery evidence, not a packet capture |
| Gateway forwarding | IPv4/IPv6 all/default/lo/eth0/eth1 forwarding read zero; IPv4 ip_forward zero; IPv6 disabled |
| Allowed public package | `is-number@7.0.0`, 3,730 tarball bytes via gateway, SHA-512 matched normal-trust public registry metadata |
| Gateway request restrictions | Wrong Host, absolute HTTPS URL, arbitrary HTTP/redirect target, CONNECT, redirect query, body declaration, encoded path and POST rejected |
| Listener after gateway requests | Zero completed connection/datagram callbacks before final positive controls |
| Actual npm installation | `npm ci --ignore-scripts` succeeded; root install-script sentinel did not appear |
| Dependency handoff | Eight files, 10,615 data bytes imported inside fresh offline container; installed dependency returned expected result |
| Cleanup | Exact-job container/network inventories and both own image tags absent; every Docker CLI close confirmed; no interrupted/unfinished mutating command |

The real install exposed npm's rejection of loading `/dev/null` as both user
and global configuration. Installer and offline bootstrap now create separate
empty config files exclusively. The repeated real install succeeded after
that fix. Lifecycle scripts remain disabled for both project and dependencies;
packages requiring those scripts or install-time binary downloads remain
unsupported. No network or script fallback was introduced.

Still missing: controlled upstream redirect responses; invalid/expired/mismatched
TLS certificates; controlled DNS rebinding/private-address fixtures; corrupt
tarball rejection; packet capture at all host/private/public/IPv6 destinations;
daemon interruption and recovery; complete cancellation/timeout/late-create
runtime acceptance; actual NVIDIA ANGLE rendering; and integration of the
fresh-container handoff into a verified HTTP coordinator. UDP silence alone
does not prove absence of traffic to an uncontrolled destination. The gateway
ingress rejection of a redirect-shaped URL does not prove upstream redirect
response handling. Unit tests cover additional validators but cannot replace
these remaining real-engine checks.

ECONNREFUSED indicates a reachable IP stack or reject policy; it is not a
network-egress denial result. In particular, the internal bridge host gateway
returned refusals. A listening host fixture/packet capture is still required
to assess that boundary. UDP sends accepted without responses may have left
the namespace; they cannot be called blocked. Route/address errors document
the local socket result, without implying receiver-side absence of packets.

No readiness or deployment approval follows from this subset. Interruption or
missing CLI-close evidence for any mutating Docker operation, including
start, exec, container/network removal, image pull and build, makes the daemon
outcome uncertain even when inventory is subsequently empty. The normal
gateway exec in this run ended after confirmed container removal; its CLI was
not killed first. Deliberate CLI interruption cannot be treated as confirmed
daemon termination. Any uncertainty keeps the development lane quarantined.

Image cleanup is scoped to the two exact UUID/role tags created by this run.
Before each build, an exact-reference inventory must show that its tag does
not already exist. Ownership is recorded before dispatching the build so a
failed client cannot skip cleanup of a partially completed build. Cleanup uses
`docker image rm --no-prune <own-tag>` and verifies an empty exact-reference
inventory for each tag. It never supplies image IDs, force, wildcard deletion
or prune. A remove failure, failed inventory, remaining tag or uncertain daemon
mutation fails cleanup and the run. The pinned official base, shared build
cache, other tags and earlier-run tags are deliberately retained and reported
in `image_retention_policy`; full image-cache removal is not claimed.

Targeted reproduction without Docker access:

```text
node test/remotion-network-evidence.test.js
node test/remotion-network-image-cleanup.test.js
```

The latter tests preexisting tags, invalid/mixed ownership, exact-tag commands,
shared-cache-preserving flags, failed removal, failed inventory and remaining
tags. The real run recorded successful removal and confirmed absence of both
newly built tags.

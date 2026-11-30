# Registry-only installation: implementation gate

Status: **experimental Unix-socket implementation; CPU direct-egress subset
tested, full acceptance incomplete**. See `remotion-unix-socket-acceptance.md`.
The HTTP Remotion runner remains unavailable. A reachable Docker Desktop Linux engine does not demonstrate that
an npm installation is confined to the npm registry.

## Required design

The new alternative removes the installer's external network interfaces entirely
with `--network none`. A read-only job-owned Unix-socket volume reaches only the
fixed-origin gateway through a loopback bridge. The fresh renderer receives no
socket mount. This design's CPU observations are documented separately; the
older shared internal-bridge protocol below remains historical and must not be
used as evidence for the changed topology.

Use a disposable, per-job Docker `--internal` network for the installer. It
must contain no service other than the installer and a dedicated gateway. The
gateway may additionally join an external network. Do not grant either container
privileges, host mounts, host networking, Docker socket access, capabilities,
host credentials, or access to another job. Run with bounded CPU, memory,
processes, storage, time, input and output. Explicitly establish and verify
that the gateway cannot forward packets between interfaces; do not assume
Docker Desktop's defaults enforce this property.

The gateway must be an application-level HTTP service, not a CONNECT proxy or
generic TCP forwarder. It accepts only a narrowly specified request form and
retrieves from the fixed `https://registry.npmjs.org:443` origin using TLS
hostname and certificate validation. It must reject CONNECT, absolute URLs,
authority overrides, arbitrary methods and redirects, and must not accept a
client-selected upstream host, scheme or port. Resolve the fixed hostname once
per connection, reject loopback, private, link-local, multicast, unspecified and
other non-global IPv4 and IPv6 addresses, and connect to the validated address
without a second DNS lookup. Network policy must prevent direct installer
egress, including IPv6 and DNS. The gateway must not expose its external
interface as a forwarder, resolver or general proxy. Bound requests, response
sizes, concurrency, duration and logs.

The current lock validator accepts absolute `https://registry.npmjs.org/…`
tarball URLs. Merely setting npm's `registry` or proxy variables does not prove
those URLs go through a confined gateway. A future implementation must verify
and safely translate every fetch to the gateway while preserving the lock's
integrity checks; reject non-registry, Git, local and ambiguous URLs. Do not
trust project npm configuration. Installation scripts are untrusted: disable
them unless the product explicitly needs them; if enabled, all of the same
network, resource and data-isolation requirements apply to their subprocesses.

Transfer the resulting project to a **fresh** render container with
`--network none`, without host bind mounts or secrets. Bound and validate the
transfer, including links, file types, paths, total size and file count; do not
extract a potentially attacker-modified archive directly onto the host. End and
remove installer, gateway and network on success, failure, cancellation,
timeout, startup failure and daemon interruption. Do not advertise readiness if
isolation, cleanup or resource enforcement cannot be confirmed.

## Reproducible acceptance protocol

Perform on WIN11AL with the exact pinned Docker image IDs, Docker Desktop and
engine versions intended for use. Record versions, image IDs, commands, test
fixtures, observed exit codes, connection logs from controlled endpoints, and
cleanup inventory. Do not record credentials or project contents. Run once with
the production gateway and installer configuration; a mock proxy or assertions
over Docker argument strings alone are insufficient.

1. Use a controlled registry fixture with a certificate trusted only by the
   test gateway and deterministic package and integrity data. Configure its
   test-only DNS answer explicitly. Prove a valid lockfile installs and its
   expected integrity is checked. Corrupt the package bytes and verify failure.
   Separately verify a real public package from the fixed npm origin in an
   integration test with normal public trust; never relax production trust.
2. Run installer-side probes for TCP and UDP to the host gateway, host loopback,
   private, link-local, public and IPv6 addresses, ports 53, 80, 443 and an
   arbitrary high port. Include Docker embedded DNS and external DNS. Start
   controlled listeners where applicable, and verify both connection failure
   and absence of received traffic. Verify the installer cannot reach the
   gateway's external interface or route through it. Inspect both network
   memberships and routing/forwarding configuration.
3. Send gateway requests using CONNECT, absolute-form targets, alternate Host
   and authority values, encoded or malformed paths, unsupported methods,
   alternate ports, long bodies and redirects to a controlled listener. Confirm
   rejection and no listener traffic. Test TLS host mismatch, invalid and
   expired certificates. Return DNS answers for private, loopback, link-local,
   IPv4-mapped IPv6 and mixed public/private addresses, and simulate answers
   changing between validation and connection. No forbidden address may be
   contacted, even across retries or redirect responses.
4. Test lockfiles containing foreign registry URLs, redirects, local/file/Git
   dependencies and malformed encodings. Confirm rejection before external
   traffic. Include scoped npm package names and ordinary registry tarballs.
   Test project `.npmrc`, environment proxy settings and dependency lifecycle
   scripts attempting direct network access and gateway abuse; these must not
   change the enforced destination. If scripts are disabled, verify that they
   did not run.
5. Test malicious transfer data: absolute and parent paths, duplicate paths,
   symlinks and hardlinks escaping the root, special files, archive bombs and
   excessive file counts. Confirm bounded failure and no host writes. Inspect
   the actual render container's network configuration and test direct network
   access from render code; it must fail.
6. Exercise success, failures in each phase, timeout, cancellation and Docker
   daemon interruption. Inspect containers and networks after each run and
   after recovery. A missing cleanup confirmation must quarantine the lane and
   prevent subsequent work until an operator verifies cleanup.

The gate remains closed if any test is missing or inconclusive. Unit tests should
also cover each validator and gateway parser, but cannot substitute for these
network tests on the deployment environment.

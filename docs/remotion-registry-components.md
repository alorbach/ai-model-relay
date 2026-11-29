# Experimental registry installation components

These components do not enable the Remotion HTTP backend. They have not passed
the deployment acceptance protocol in `registry-isolation-validation.md`.

`sandbox/remotion-registry/lock.cjs` validates package metadata and lockfile v3,
rejects local, Git, aliased, bundled and foreign dependencies, requires canonical
SHA-512 integrity, and rebases every supported tarball URL to one private IPv4
gateway address on port 8080. It returns the exact tarball path allowlist for the
gateway. Source lock bytes have a SHA-256 digest; each rebased dependency retains
its original SHA-512 integrity. npm still verifies downloaded package bytes.
Percent escapes, registry metadata endpoints, tags and noncanonical URLs are
deliberately unsupported.

The gateway accepts only HTTP/1.1 GET requests for that exact allowlist and
authority. It discards incoming headers and uses `safe-https-download.js` for
fresh direct TLS connections to `https://registry.npmjs.org:443`, public-only DNS
answers, address pinning, peer-address checking, normal certificate/hostname
validation, and zero redirects. Requests, active sockets, concurrency, bytes and
time are bounded; response metadata, project information and network errors
are not logged. CONNECT, upgrades, bodies, proxy headers and alternate
authorities are rejected. Its container entrypoint requires global IPv4
forwarding and IPv4/IPv6 forwarding on all/default and every existing interface
to read zero. Where a kernel exposes `force_forwarding`, that control must also
read zero on each interface. Older kernels without `force_forwarding` are
supported only when their interface proc directories can be enumerated and all
required forwarding controls can be read; unreadable/missing forwarding
controls or unconfirmed directory inventories fail closed. Runtime acceptance
must still verify the exact kernel and all effective forwarding controls. The
gateway binds only the configured private interface.
This application check does not prove Docker's network or host isolation.

The installer extracts the existing bounded project format inside its container,
validates and rebases the lock, and runs an absolute npm executable with a clean
environment, disabled lifecycle scripts, disabled audit/fund calls and no retry.
It rejects `npm-shrinkwrap.json` case-insensitively in archive path components
before extraction and checks the root again before rebasing, so npm cannot
prefer a separate lockfile over the validated package-lock.
It exports only a constant success record. There is no project archive transfer
or renderer handoff yet.

Build either Dockerfile from the repository root with `NODE_IMAGE` set to a
verified digest-pinned Linux Node image. Record final immutable image IDs; a
base tag alone is insufficient. No image build or container runtime acceptance
is implied by source/unit-test success.

Before any development execution, an owning orchestrator must create a unique
`--internal` network containing only this installer and its gateway, attach only
the gateway to a separate external network, pass the same validated path list
and gateway address to both containers, disable IPv4 and IPv6 forwarding on the
gateway, and confirm the real network memberships and sysctl values. Both
containers require read-only roots, a non-root user, all capabilities dropped,
no-new-privileges, no host mounts, no Docker socket, no secrets, bounded tmpfs,
CPU/memory/PIDs/file sizes and a whole-job deadline. Do not expose/publish a
gateway port. The installer must have no other network, usable DNS or IPv6
egress. No host process may execute the installer against user data.

Remaining mandatory work: implement and verify network orchestration and
cleanup/quarantine on every exit path; demonstrate direct TCP/UDP, DNS, host and
IPv6 bypass prevention on the target Docker engine; test fixed-origin TLS/DNS
and integrity failures with controlled endpoints; and implement bounded,
validated transfer into a fresh `--network none` renderer. Until every required
acceptance result exists, keep the public runner fail-closed.

Run component tests explicitly with:

```text
node test/remotion-registry.test.js
python -B test/remotion-registry.test.py
```

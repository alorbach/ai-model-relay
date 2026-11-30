# Experimental registry installation components

These components do not enable the Remotion HTTP backend. They have not passed
the deployment acceptance protocol in `registry-isolation-validation.md`.

## Unix-socket transport (CPU subset runtime-tested)

Real direct-egress, npm integrity, bounded handoff and cancel/timeout cleanup
observations are recorded in `remotion-unix-socket-acceptance.md`. This subset
does not complete controlled TLS/DNS/redirect/recovery or GPU/media acceptance.

Use `transport: 'unix'` for the new development integration. It replaces the
shared internal bridge with a uniquely generated Docker volume holding only a
Unix socket. The installer has `--network none`, no GPU, runc, and a read-only
mount of that channel. `registry_bridge.py` exposes only a fixed loopback
127.0.0.1:8080 to fixed Unix-socket relay. The gateway listens only on that
socket and uses the existing exact tarball allowlist/fixed-origin HTTPS logic;
it has one external bridge interface and no project/source access. The renderer
gets neither the socket volume nor a network interface. Loopback remains
available inside each no-network namespace. No host bind mount or published
port is introduced.

The installer compares the actual original project-lock SHA256 with the trusted
coordinator's expected hash before invoking npm. Its private cache directory is
keyed by that hash and deleted with the container. Lifecycle scripts remain
disabled. Container/image/security/mount inventories are checked, gateway
readiness precedes npm, and gateway/container/volume cleanup precedes renderer
EOF. The regular-file receiver rejects an incomplete/trailing stream before
running any project. These source checks and mocks are not proof of real-engine
network isolation. See `render-remotion-sandbox.md` for API/queue integration
and remaining acceptance blockers. The following original bridge transport is
retained for its historical evidence harness only.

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
Uploaded projects and dependency packages always run with `--ignore-scripts`.
Packages that require install/postinstall scripts, native compilation, or
downloaded binaries are consequently unsupported unless their required assets
already exist in the verified package/image. The lane does not silently enable
scripts or broaden network access to make such projects work. npm receives two
distinct, exclusively created empty user/global config files; using `/dev/null`
for both config levels fails with current npm's duplicate-config protection.
It rejects `npm-shrinkwrap.json` case-insensitively in archive path components
before extraction and checks the root again before rebasing, so npm cannot
prefer a separate lockfile over the validated package-lock.
By default it emits no project contents. The experimental orchestrator enables
`RELAY_REGISTRY_EXPORT=1` to stream installed files through the regular-file
handoff below; installation subprocess output is discarded.

`src/remotion-registry-sandbox.js` is an explicit `developmentEnabled` harness,
never an operational backend. Each invocation creates unique internal and
external bridge networks, attaches only the gateway to the external network,
uses pinned image IDs, sets forwarding/IPv6 sysctls, disables installer DNS with
an explicit loopback resolver, and bounds CPU, memory/swap, processes, tmpfs,
file sizes, input/output, logs and duration. It inspects configured network
memberships, image IDs and major resource/security settings. Gateway readiness
is emitted only after its own forwarding checks and successful private bind.
Unexpected gateway exit cancels installation. Container removal and absence
checks precede network removal and absence checks on all exit paths. CLI or
cleanup uncertainty quarantines this lane for the lifetime of the instance.

These checks do **not** establish deployment isolation. In particular, an
explicit `--dns 127.0.0.1` is not proof that Docker's embedded resolver cannot
be used, and the `--internal` flag is not a substitute for the required direct
TCP/UDP/host/IPv6 probes. No firewall privilege or unrestricted fallback is
used. This development harness must not receive production user work; it is
provided to run the acceptance protocol with disposable fixtures. Process
restart does not preserve its in-memory quarantine. Before a restart after
daemon interruption, an operator must inventory/remove any `relay-registry-*`
containers/networks; the public lane remains unavailable throughout.

`sandbox/remotion/installed_project.py` exports/receives a versioned,
uncompressed stream of bounded JSON file headers and exact file bytes. The
host relays these bytes without extraction. The importer runs only inside a
fresh, offline render container and requires a previously absent destination;
it rejects traversal, absolute/noncanonical paths, duplicate paths, prefix
collisions, unknown record fields, nonregular record types, invalid sizes,
missing/truncated footers and trailing bytes. It limits individual files to
64 MiB, total bytes to 1 GiB and file count to 30,000. A separate cumulative
30,000-directory budget is charged before creating any implicit parent paths.
Export also bounds
directory entries and rejects symlinks, hardlinks and special files; generated
`node_modules/.bin` alias directories are omitted. Execute permission is the
only transferred permission bit. UID/GID, arbitrary modes and links have no
representation. A fresh bootstrap `installed` mode consumes this format and
renders without running npm. This mode is not exposed through HTTP or the
existing sandbox runner. A trusted caller must validate/derive the tarball
allowlist with `prepareInstallation` before invoking the experimental harness;
the installer independently validates its actual project lock.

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

Remaining mandatory work: verify real network orchestration and
cleanup/quarantine on every exit path; demonstrate direct TCP/UDP, DNS, host and
IPv6 bypass prevention on the target Docker engine; test fixed-origin TLS/DNS
and integrity failures with controlled endpoints; and integrate/verify bounded
transfer into a fresh `--network none` renderer. Until every required
acceptance result exists, keep the public runner fail-closed.

Run component tests explicitly with:

```text
node test/remotion-registry.test.js
node test/remotion-registry-sandbox.test.js
python -B test/remotion-registry.test.py
python -B test/remotion-transfer.test.py
```

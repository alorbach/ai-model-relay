# Offline Remotion npm rebuild

The internal development pipeline can explicitly insert a CPU-only lifecycle
stage between the script-disabled registry installer and the installed-project
renderer. The public runner returns `remotion_lifecycle_acceptance_required`.
There is no HTTP setting, user-controlled image, or application setting for
enabling this stage. Its availability always reports `operational: false`.

The installer must exit and confirm cleanup before the private handoff starts.
The host temporarily stores at most 1 GiB of file data plus bounded framing in
a unique temporary directory. It records byte count and SHA-256 without
extracting any project files. A fresh container verifies both and imports
regular files before running npm. Container inspection checks the selected
immutable image, runc, `--network none`, private PID/IPC/cgroup namespaces,
unprivileged UID, dropped capabilities, no-new-privileges, read-only root, job
tmpfs, and a fixed environment. There are no GPU requests, Docker socket,
registry channel, explicit host mounts, or shared job caches. CPU, memory and
swap, PID count, file size and stage duration are bounded.

The bootstrap reaps remaining namespace processes before exporting. The
renderer accepts a fresh, bounded regular-file transfer and starts only after
valid framing, matching footer, EOF and confirmed lifecycle teardown. A failed
job never authorizes EOF. Termination requires confirmed Docker CLI closure and
an engine inventory showing the exact job container absent. An unconfirmed
termination quarantines the runner instance. Lifecycle output is arbitrary
project-controlled content, including data shaped to look like a valid
transfer. Its successful import provides structural validation only.

The pipeline stages up to 1 GiB of rendered output in a private temporary file.
Only confirmed teardown, the expected MP4 file header, and matching measured
size authorize delivery to the internal development sink. The pipeline records
SHA-256 and removes staging files. Independent full-media verification and
publication approval remain separate gates.

## Compatibility

The contract is a restricted npm 11 `rebuild --offline`. It uses
`--dangerously-allow-all-scripts` inside the disposable lifecycle container
to override package script approvals and exercises the installed dependency's
`preinstall`, `install` and `postinstall` events. It follows npm rebuild
semantics. npm ci's full root lifecycle and linked-package `prepare` are
outside this contract. Workspaces and overrides are rejected and the
initial tree must be free of project npm config files and shrinkwrap files.
The installed-project transfer omits generated `node_modules/.bin` directories
and rebuild disables generating bin links. Scripts that need those aliases
can fail.

The image provides Node, npm and Python without a provisioned native build
toolchain or predownloaded binaries/headers. Scripts that need a compiler, an
external download or additional runtime libraries can fail. Successful script
completion alone supplies no guarantee that a generated native artifact is
compatible with the render image. [npm rebuild documentation](https://docs.npmjs.com/cli/v11/commands/npm-rebuild/)

## Verification

```powershell
node test/remotion-lifecycle-sandbox.test.js
node test/remotion-pipeline.test.js
node test/sandbox-python.test.js
node scripts/remotion-lifecycle-acceptance.js 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'
```

The real-engine harness builds from a small, enumerated source context on an
already-present official Node digest. Its Docker build may use Debian package
repositories for Python. Runtime fixtures use a CPU-only lifecycle container
and a fresh CPU-only receiver. The harness does not contact the Bot or Relay.
It removes only the unique acceptance image tag and leaves shared build
layers in Docker's cache.

The synthetic CPU-only run on Docker Engine 29.8.2 used Node 24.22.3 and
npm 11.19.1. The receiver imported 2339 bytes and found all three dependency
lifecycle markers. The probe saw only loopback, no IPv4 routes, and
`ENETUNREACH` for an external test address. Bad digest, npm failure, attempted
symlink export and cancellation all yielded zero output bytes and confirmed
termination. These fixtures cover one image and one engine, leaving daemon
interruption and broader adversarial isolation acceptance open.

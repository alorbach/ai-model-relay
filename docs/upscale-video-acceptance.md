# Video upscaling acceptance: blocked

No production release or activation follows from these tests. Actual CPU decoder
acceptance on own synthetic media passed; CUDA, GPU OOM and production shared-queue
acceptance remain unverified by this suite. Existing image/checkpoint research
results do not satisfy those gates.

## Reproducible CPU checks

Run `node test/upscale-video-sandbox.test.js`,
`node test/upscale-video-boundaries.test.js` and
`python -B test/upscale-video-verifier.test.py` (Python 3.8+).
The first two use Docker CLI doubles. The third executes the actual verifier's
contract functions against synthetic decoder objects; it does not load PyAV or
parse media on the host. A passing result proves the modeled rejection and
cleanup behavior only.

## Observed CPU-only real decoder acceptance

`scripts/upscale-video-decoder-acceptance.js` runs
`scripts/upscale-video-decoder-cases.py` inside the existing immutable image
`sha256:cbb9b88f23033f05a8160db466a79841983095bad98468ba4dbab9eabb06a330`.
It injects the current verifier source over stdin, records its exact SHA-256,
creates only own synthetic Matroska files, and runs the actual verifier in
separate bounded Python subprocesses. It never imports Torch or the CUDA worker.
The container uses `runc`, network none, no GPU request, no NVIDIA device nodes,
read-only root, UID 10001, dropped capabilities, no-new-privileges, 2 CPUs,
1 GiB RAM/no swap expansion, 64 PIDs, 256 MiB tmpfs, bounded output/file size and
a 45-second `container start` CLI deadline. Other CLI operations have a 15-second
deadline; termination confirmation adds at most two seconds per CLI. Each
verifier subprocess has a 10-second deadline.

Reproduce with absolute Docker executable and evidence destination paths:

```powershell
node scripts/upscale-video-decoder-acceptance.js `
  'C:\Program Files\Docker\Docker\resources\bin\docker.exe' `
  'D:\git\alorbach\ai-model-relay\docs\upscale-video-decoder-evidence.json'
```

[The observed report](upscale-video-decoder-evidence.json) records four positive
checks of independently generated CPU H.264 verifier fixtures with 2x/4x target
dimensions, with and without non-silent PCM. These targets were not produced by
an upscaler. It also records rejection of
corrupt source, truncated Matroska, extra video/audio streams, unsupported audio
rate, oversized dimensions, excessive timeline and corrupt output. All twelve
cases passed. The container exited 0 without OOM, removal returned 0, independent
exact-name inventory was empty, and all Docker CLI exits were confirmed.
These CPU-generated outputs establish decoder/contract behavior only. They do
not demonstrate CUDA inference, production queue integration, exhaustive hostile
decoder resistance, GPU pressure, cancellation or timeout cleanup.

The harness handles SIGINT/SIGTERM as cancellation and attempts bounded cleanup
before returning a failed result; repeated signals do not force an early exit.
An in-flight `container create` is allowed to finish within its deadline before
cleanup to avoid confusing client cancellation with a rolled-back daemon change.
Other active test CLI operations are killed and awaited with a bounded close
grace. Cleanup CLI operations continue despite additional signals. Every test
failure still attempts exact-name force-removal and independent absence lookup.
`node test/upscale-video-decoder-lifecycle.test.js` fault-tests these paths with
CLI doubles, including missing close evidence and unsuccessful cleanup.

SIGKILL, forced Windows process termination, machine failure, or an unavailable
Docker daemon cannot be made cleanup-safe by JavaScript signal handlers. A
timed-out create can also remain pending in the daemon after client termination;
the report marks create completion unconfirmed rather than claiming full cleanup
from a momentarily empty inventory. These cases require operator inspection of
the exact generated container name in the report. The existing real decoder
report predates this async signal-handling revision; its media observations remain
recorded, but real interrupted-container cleanup has not been exercised.

The boundary cases include oversized streamed input, stderr flooding, malformed
container IDs, a still-running or OOM-killed container, successful removal with
nonempty independent inventory, source framing mismatch, stream failure,
overlapping execution and cancellation. Contract cases include dimension,
packet/frame/count/timeline limits, unsupported codecs/streams, invalid audio
timing and changes in PCM packet bytes and timing. Existing lifecycle tests cover
stdout overflow, timeout and CLI exit uncertainty. Producer and verifier
regressions cover cancellation before daemon create completes, a timed-out
create followed by an empty inventory, and cancellation during removal.
Quarantine must remain sticky when daemon create completion, process
termination or independent container absence is uncertain.

## Required real acceptance gates

All GPU work must enter through the already running Relay's authenticated HTTP
upload/job/poll/artifact/cancel flow and its existing shared JobManager. Do not
start a second server, create a private JobManager, invoke the worker directly,
enable validation flags to admit the test, or restart the running Relay. If the
existing instance refuses admission because evidence is missing, record the
blocked gate; an admission refusal is not a successful GPU test.

| Gate | Required recorded evidence | Current result |
| --- | --- | --- |
| Shared queue | Production job IDs and queue ordering with other GPU consumers; cancellation before start causes no GPU launch | Not verified |
| CUDA and output | 2x and 4x actual CUDA inference, independent full output decode, exact VFR and PCM signatures for audio/no-audio fixtures | Not verified |
| Hostile decoder inputs | Truncated/corrupt Matroska, excessive dimensions/frames/packets, wrong streams/codecs, unsupported timing, oversized data; no downloadable artifact | Not verified |
| Resource boundary | Actual RAM/tmpfs/output limits and bounded wall time; GPU OOM failure causes no publication and subsequent queued work remains safe | Not verified |
| Abort and timeout | Abort/timeout during inference and verification; all CLI exits and exact named-container absence independently confirmed before lane release | Not verified |
| Storage lifecycle | Failed/cancelled jobs produce no accessible artifact; leases and pending storage released only after confirmed cleanup | Not verified |
| Independent review | Review actual implementation plus image identity and the complete real evidence set | Pending |

For every case record the immutable image ID, Relay build/revision, case identity,
job ID, requested scale, input/output size and SHA-256 where applicable, terminal
status/code, termination confirmation, artifact rejection or verified artifact,
and independently observed container cleanup. Record absent evidence explicitly;
an exit code, success marker, synthetic mock or operator flag cannot stand in for
an actual observation. A GPU capacity policy must be established because Docker
does not supply per-job VRAM isolation.

The historical direct-worker smoke and isolated adversarial test fail before
process or server creation. Their retained procedures use private queues. An
unset `RELAY_UPSCALE_SMOKE` reports a skip.

## Authenticated HTTP fixture acceptance

The operator can exercise two repository-owned 32×32 FFV1 Matroska fixtures at
2× and 4× through an already running Relay that was explicitly provisioned for
fixture acceptance. The fixtures have a gap in the video timeline. One also
contains non-silent mono 48 kHz PCM. The client sends them through the normal
paired upload API and uses `/v1/relay/operator/video-upscale` to submit, poll,
cancel and retrieve the result. The operator path uses the same JobManager,
storage budget, CUDA producer, and independent CPU verifier as the serving path.

Provision the Relay with its shared private upload and artifact roots, pinned
video image, absolute Docker CLI path and `AI_MODEL_RELAY_UPSCALE_SANDBOX_ENABLED=1`.
Set `AI_MODEL_RELAY_UPSCALE_VIDEO_ACCEPTANCE_TOKEN_SHA256` to the lowercase SHA-256
of a separately generated 64-character lowercase hex secret (32 random bytes,
hashed as the UTF-8 hex string). The operator header must match that digest on
every request from the loopback socket. Normal paired origin and bridge token
checks apply to both the upload and operator job. The Relay validates both the
completed upload metadata and the exact bytes it sends to the workers. The
operator path admits one fixture job at a time.

In the calling shell, supply the existing paired origin in
`AI_MODEL_RELAY_VIDEO_ACCEPTANCE_ORIGIN`, the bridge token in
`AI_MODEL_RELAY_VIDEO_ACCEPTANCE_BRIDGE_TOKEN`, and the separate hex secret in
`AI_MODEL_RELAY_VIDEO_ACCEPTANCE_TOKEN`. Run the following from the repository
against the provisioned loopback port:

```powershell
node scripts/upscale-video-http-acceptance.js 8765 C:\path\to\new-video-fixture-report.json
```

The JSON report records acceptance and terminal status, input/output digests,
fixture name, image and job IDs, server-reported verification and termination,
and source deletion. If admission remains uncertain after an idempotent retry,
the report includes the request and upload IDs for correlation. It sets
`serving_evidence: false` even after all four
successful downloads. The serving assertions remain governed by the real
acceptance gates above. Queue observations under competing real workloads,
hostile inputs, OOM, timing of cancellation or timeout, and independent
operator inventory remain separate acceptance work. No live run is recorded
for this fixture endpoint. The coordinator route tests cover its HTTP contract
and quarantine behavior using worker doubles.

# Video upscaling acceptance

The supervised Build 44 run passed four fixed CUDA fixtures through the Relay's
operator HTTP path. Build 45 passed the fixed malformed-media and input-size
checks through the same shared queue and ran successful CUDA controls before
and after them. Production acceptance remains subject to the gates below.

## Observed Build 44 operator HTTP acceptance

On 2026-12-01 at 02:13–02:14 UTC, version 1.0.12 build 44
(`944005e482e81f00f8157e3360d6b74a0e80a4d0`) ran the paired upload, job, poll,
and download flow on a single Relay. The finalized session recorded `passed`
and `safe_to_stop: true`. Its video-report SHA-256 matched the case report.
The immutable image was
`sha256:cbb9b88f23033f05a8160db466a79841983095bad98468ba4dbab9eabb06a330`.

| Fixture | Scale | Input bytes | Output bytes | Download SHA-256 |
| --- | ---: | ---: | ---: | --- |
| No audio | 2× | 2,208 | 2,589 | `822c36797403a986dea587bc0df7ce096e41998e6b3ed35a33f333d1b5b39a09` |
| No audio | 4× | 2,208 | 4,354 | `b5c706d20cb875afe4c9d0ddf3a180d665f4bac7cc15278641a9c91a324d2c4b` |
| Mono PCM | 2× | 17,758 | 18,109 | `b572b7389e3cbaf3b85b0fc837e914839b18fe187e8dbb080d5974de39b26966` |
| Mono PCM | 4× | 17,758 | 19,874 | `99ca43d7238281ec09def64ea2b1e5942469a95704f3741c35e13c850312dda4` |

Every case returned HTTP 202, appeared as a distinct completed job in the
same Relay's JobManager, and returned HTTP 200 on download. The downloaded
Matroska bytes matched the manifest size and SHA-256. The Relay reported
verification by the separate CPU decoder for all four results. That verifier
fully decodes the video, compares scaled dimensions and the exact frame PTS and
durations, and compares PCM packet data and timing when audio is present.

The Relay confirmed worker termination in all four cases, and the launcher
passed its final Docker quiescence check. An incorrect bridge credential
received HTTP 403. An incorrect operator credential and the public artifact
route each received HTTP 404. Deleting each test upload returned HTTP 200,
followed by HTTP 404 on an authenticated lookup. The session and case report
both recorded `serving_evidence: false`.

## Observed Build 45 operator fault acceptance

On 2026-12-01 at 03:44:32–03:44:56 UTC, the protected Build 45 session ran six
video cases through the installed Relay with the same immutable video image.
The video report recorded `fixture_rejections_passed`. The session passed,
matched both case reports by SHA-256 and recorded `safe_to_stop: true` and
`serving_evidence: false`. [Protected session client](../scripts/build45-upscale-failure-acceptance.js)

| Case | Input bytes | Observed job result | Owner artifact |
| --- | ---: | --- | --- |
| Initial no-audio 2× control | 2,208 | HTTP 202, then `completed` | HTTP 200, 2,589 bytes |
| Truncated Matroska header | 16 | HTTP 202, then `failed` with `upscale_artifact_invalid` | HTTP 404 |
| Extra video stream | 3,069 | HTTP 202, then `failed` with `upscale_artifact_invalid` | HTTP 404 |
| 514-pixel-wide FFV1 frame | 4,591 | HTTP 202, then `failed` with `upscale_artifact_invalid` | HTTP 404 |
| Input byte limit | 33,554,433 | HTTP 413 with `upscale_input_limit` before queue admission | No admitted job |
| No-audio 2× control after rejections | 2,208 | HTTP 202, then `completed` | HTTP 200, 2,589 bytes |

Both controls passed the Relay's independent video verification, and the
downloaded bytes matched each manifest's size and SHA-256. All five admitted
jobs matched terminal records in the shared JobManager. The three invalid
media cases had empty artifact manifests and confirmed producer and verifier
cleanup. The 413 case left the queue unchanged. Every upload returned HTTP 200
on deletion and HTTP 404 on the subsequent lookup. For each admitted job, an
incorrect pairing received HTTP 403, while an incorrect operator credential
and the public artifact route received HTTP 404.

This evidence covers the listed fixtures and the input byte boundary. Real
GPU out-of-memory, cancellation and timeout during video inference or
independent verification remain open.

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
| Shared queue | JobManager IDs and queue ordering with other GPU consumers; cancellation before start causes no GPU launch | Four Build 44 jobs and five Build 45 jobs matched the shared JobManager records. Real contention and queued cancellation remain open. |
| CUDA and output | 2x and 4x actual CUDA inference, independent full output decode, exact VFR and PCM signatures for audio/no-audio fixtures | Passed for four Build 44 fixtures and two Build 45 no-audio 2× controls. |
| Hostile decoder inputs | Truncated/corrupt Matroska, excessive dimensions/frames/packets, wrong streams/codecs, unsupported timing, oversized data; no downloadable artifact | Build 45 passed three fixed invalid-media cases and a pre-queue oversized input rejection. Broader real decoder stress coverage remains open. |
| Resource boundary | Actual RAM/tmpfs/output limits and bounded wall time; GPU OOM failure causes no publication and subsequent queued work remains safe | Build 45 confirmed the input byte limit. RAM, tmpfs, output storage, GPU OOM and real timeout behavior remain open. |
| Abort and timeout | Abort/timeout during inference and verification; all CLI exits and exact named-container absence independently confirmed before lane release | Not verified |
| Storage lifecycle | Failed/cancelled jobs produce no accessible artifact; leases and pending storage released only after confirmed cleanup | All ten Build 44 and Build 45 uploads were deleted and verified absent. The three Build 45 failures exposed no artifact. Cancelled job coverage remains open. |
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
`serving_evidence: false` after a successful fixture run. The serving assertions
remain governed by the real acceptance gates above. Queue observations under
competing real workloads, broader hostile input coverage, resource exhaustion
including CUDA OOM, and cleanup during running cancellation or timeout remain
open. The coordinator route tests cover the HTTP contract and quarantine
behavior using worker doubles.

## Scoped failure and recovery acceptance

A supervised fault run requires `AI_MODEL_RELAY_UPSCALE_VIDEO_FAULT_ACCEPTANCE=1`
on a Relay built with this suite. The normal paired origin, operator credential,
pinned image, private storage and shared JobManager requirements apply. The
operator route accepts only compiled case names, each bound to an exact fixture
SHA-256, byte length and scale. The standard fixture cases keep their original
request format. Run with other clients paused and confirm cleanup before
resuming them.

With the same client configuration as the fixture acceptance above, invoke:

```powershell
node scripts/upscale-video-fault-acceptance.js 8765 C:\path\to\new-video-fault-report.json
```

| Case | Required observation |
| --- | --- |
| Invalid media | The fixed truncated header, extra-video-stream file, and 514-pixel-wide FFV1 file produce failed jobs, confirmed cleanup, and HTTP 404 for each artifact. Verified controls bracket these failures. |
| Input limit | A finalized 33,554,433-byte synthetic upload receives HTTP 413 at video admission before any job is enqueued. The source upload is deleted and absent on lookup. |
| Recovery | A fixed 2× control succeeds after the rejection cases. The new job publishes a verified artifact with matching download size and SHA-256. |

The suite requires the server's cleanup confirmation for each started worker.
The sandbox confirms process termination and queries exact-name container
absence after removal. Each known
source upload is checked absent after deletion. An uncertain admission or
cleanup stops the plan and records the known identifiers for supervised
recovery. Every report has `serving_evidence: false`. A successful report state
is `fixture_rejections_passed`.

Running cancellation and timeout are blocked. The pinned Real-ESRGAN runner can
print `Tile N/M` after a caught runtime error. CUDA execution is asynchronous.
These cases require a reviewed immutable image with a worker marker emitted
after a successful synchronized CUDA operation. The operator route rejects
both case names and the report lists them as blocked.

`node --test test/upscale-video-fault-acceptance.test.js` runs the cases over
loopback HTTP with real shared storage and JobManager, using Docker CLI doubles.
Those tests also cover disabled and unauthorized fault requests, the blocked
lifecycle cases, and unconfirmed container absence that retains the lane and
source pin.

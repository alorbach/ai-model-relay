# Video upscaling acceptance

The supervised Build 44 run passed four fixed CUDA fixtures through the Relay's
operator HTTP path. Build 45 passed the fixed malformed-media and input-size
checks through the same shared queue and ran successful CUDA controls before
and after them. Build 46 passed cancellation and timeout at a synchronized
post-forward barrier on real CUDA. Build 48 passed a bounded process-local
CUDA allocator OOM and recovery. Production acceptance remains subject to the
scope and limits below. The protected Build 48 host subsequently enabled
paired video serving in normal mode.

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

This evidence covers the listed fixtures and the input byte boundary.

## Observed Build 46 video lifecycle acceptance

On 2026-12-01 at 05:39–05:41 UTC, version 1.0.12 build 46
(`e79cd3f97089e19f64d1cf56b74e9aa907c19c02`) ran the fixed no-audio 2×
fixture through the authenticated operator route and shared JobManager. The
run used the same immutable video image as Build 45 and the test-worker
SHA-256 `7e60488bc41701f7e46c2e928043657136d1b59e40afd9cd716ddad6122b0d32`.

| Case | Queue job | Observed result | Owner artifact |
| --- | ---: | --- | --- |
| `cancel-running` | 1 | Owner cancelled at the held barrier. `cancelled` with `local_job_cancelled`. | HTTP 404 |
| `timeout-running` | 2 | The five-second timer elapsed at the held barrier. `failed` with `upscale_timeout`. | HTTP 404 |
| `after-lifecycle` | 3 | `completed` with independent CPU verification and matching download digest. | HTTP 200 |

Both stopped jobs reached `paused_after_first_cuda_forward`. The worker
marked the barrier after synchronizing the CUDA output of a successful
model forward and waited inside the forward hook. The observations cover
stopping at that barrier. Kernel interruption and stopping during independent
verification remain untested. All three jobs confirmed termination and
container absence. Both stopped jobs confirmed storage cleanup, and all
three uploads returned HTTP 404 after deletion.

The protected session verified the report SHA-256
`92f98f4407d1c02d6b5a586807a51c6eb49cfbb701c28b36b2c309b277575e8f`,
the idle queue, Docker quiescence and the five stores. The verified control
artifact remains private under its normal retention policy. Build 46 returned
to normal mode, and the temporary operator credential was rejected. The
report recorded `passed`, `safe_to_stop: true` and `serving_evidence: false`.

## Observed Build 48 CUDA allocator OOM acceptance

On 2026-12-01 at 06:11–06:13 UTC, version 1.0.12 build 48
(`7e245739c2b8eb326b1d380dae94d7c15e7f6373`) ran two jobs on the shared
JobManager using the same immutable video image. The test-worker SHA-256 was
`18743dbf6def823f5504818c59c4a0edcadb3fcbbb9ef746a3544d67cff54dca`.

| Case | Queue job | Observed result | Owner artifact |
| --- | ---: | --- | --- |
| `allocator-oom` | 1 | `failed` with `upscale_cuda_allocator_oom`. Worker marker and Docker exit state matched. | HTTP 404 |
| `after-allocator-oom` | 2 | `completed` with independent CPU verification and matching download digest. | HTTP 200, 2,589 bytes |

The failed job confirmed termination, container absence and workspace
cleanup. Both test uploads were deleted and verified absent. The protected
session verified an idle queue, Docker quiescence and the five stores. The
private control artifact remains subject to normal retention. The report
recorded `passed`, `safe_to_stop: true` and `serving_evidence: false`. Its
verified SHA-256 is
`da5ba58fef93305ead2a048cd98426d21ec3c2b4d93f149e7641b8c5f85f6bec`.
Normal Build 48 readiness was confirmed at 06:14:31 UTC with the five
stores, existing upload witness and paired origins verified. The temporary
operator credential returned HTTP 404.

This case confirms a real PyTorch CUDA allocator refusal under the 16 MiB
process-local limit and successful recovery. Host VRAM exhaustion and system
memory limits remain open.

## Observed Build 48 paired video serving

On 2026-12-01 at 06:26:07 UTC, the protected Build 48 host confirmed normal
readiness with video serving enabled. One paired request to
`POST /v1/relay/jobs/render/upscale` submitted the 17,758-byte PCM fixture at
4×. HTTP 202 led to a completed job in the shared GPU queue, and the
independently verified 19,874-byte Matroska artifact returned HTTP 200. Its
download SHA-256 matched the manifest. The test upload returned HTTP 404
after deletion, and the launcher confirmed worker termination, Docker
quiescence, the five stores, and the pre-existing upload witness. Operator
routes were disabled. The private control artifact follows normal retention.
The [paired profile](upscale-jobs.md#exact-media-contract) accepts Matroska at
2× or 4×, with at most 32 MiB of input, 512×512 source dimensions, 1,800
frames, a 60-second timeline and optional PCM audio. The artifact limit is
128 MiB. This activation applies to the tested host and pinned image. The
report SHA-256 is
`e1eed6235d0f63042b16c485e82e11d9d16265dadf9909378ec0b13b25d505a8`.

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

## Acceptance evidence and remaining limits

All GPU test jobs use the provisioned Relay's authenticated HTTP
upload/job/poll/artifact/cancel flow and its shared JobManager. Operator-mode
tests keep serving validation flags disabled. A supervised restart uses
the same verified package and private stores while the queue is idle.

| Gate | Required recorded evidence | Current result |
| --- | --- | --- |
| Shared queue | JobManager identity and cancellation before execution | Four Build 44 jobs, five Build 45 jobs, three Build 46 jobs and three Build 48 jobs matched shared JobManager records. Queued cancellation is covered by route tests. Real mixed-workload contention remains unmeasured. |
| CUDA and output | 2x and 4x actual CUDA inference, independent full output decode, exact VFR and PCM signatures for audio/no-audio fixtures | Passed for four Build 44 fixtures, two Build 45 no-audio 2× controls and the Build 46 and Build 48 recovery controls. |
| Hostile decoder inputs | Truncated/corrupt Matroska, excessive dimensions/frames/packets, wrong streams/codecs, unsupported timing, oversized data; no downloadable artifact | Build 45 passed three fixed invalid-media cases and a pre-queue oversized input rejection. Broader real decoder stress coverage remains open. |
| Resource boundary | Actual RAM/tmpfs/output limits and bounded wall time; GPU OOM failure causes no publication and subsequent queued work remains safe | Build 45 confirmed the input byte limit. Build 46 confirmed the post-forward timer. Build 48 confirmed allocator OOM cleanup and recovery under a process-local limit. RAM, tmpfs, output storage, host VRAM exhaustion and timeout outside the barrier remain open. |
| Abort and timeout | Observe abort and timeout at the tested execution stages, CLI termination and exact-name container absence before lane release | Build 46 passed at the synchronized post-forward barrier. GPU-kernel interruption and abort/timeout during independent verification remain open. |
| Storage lifecycle | Failed/cancelled jobs produce no accessible artifact; leases and pending storage released only after confirmed cleanup | The rejected Build 45 jobs, stopped Build 46 jobs and Build 48 allocator OOM exposed no artifacts. All 16 test uploads, including the normal-route smoke, were deleted and verified absent. |

For every case record the immutable image ID, Relay build/revision, case identity,
job ID, requested scale, input/output size and SHA-256 where applicable, terminal
status/code, termination confirmation, artifact rejection or verified artifact,
and independently observed container cleanup. Record absent evidence explicitly;
an exit code, success marker, synthetic mock or operator flag cannot stand in for
an actual observation. The paired profile serializes GPU jobs within the
Relay. Docker supplies no per-job VRAM quota for activity outside that queue.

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
competing real workloads, broader hostile input coverage and host resource
exhaustion remain open. The coordinator route tests cover
the HTTP contract and quarantine behavior using worker doubles.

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

The six-case fault report retains its original scope. For the separate
post-forward lifecycle suite, also set
`AI_MODEL_RELAY_UPSCALE_VIDEO_LIFECYCLE_ACCEPTANCE=1` in the supervised
operator window and use the same paired client credentials:

```powershell
node scripts/upscale-video-fault-acceptance.js --lifecycle 8765 C:\path\to\new-video-lifecycle-report.json
```

The lifecycle cases use the pinned image and a wrapper that writes a
nonce-bound marker after CUDA synchronization. The operator gate stays off
by default, and the reports carry `serving_evidence: false`.

The same operator configuration supports a separate bounded CUDA allocator
OOM case followed by a verified 2× control:

```powershell
node scripts/upscale-video-fault-acceptance.js --allocator-oom 8765 C:\path\to\new-video-oom-report.json
```

After the synchronized forward, the test worker sets a 16 MiB process-local
limit on the native PyTorch CUDA allocator and makes one 64 MiB CUDA allocation
request. A pass requires the typed allocator exception, matching Docker exit
state, confirmed cleanup, artifact absence and a successful recovery job.
[PyTorch 2.5.1 allocator API](https://github.com/pytorch/pytorch/blob/v2.5.1/torch/cuda/memory.py)

Build 48 passed this case on CUDA. Host VRAM exhaustion, GPU contention and
system memory limits remain separate acceptance gates.

`node --test test/upscale-video-fault-acceptance.test.js` runs the cases over
loopback HTTP with real shared storage and JobManager, using Docker CLI doubles.
Those tests also cover disabled and unauthorized requests, missing or
prematurely exited barriers, and unconfirmed container absence that retains
the lane and source pin.

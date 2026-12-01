# Existing local ASR API: optional sandbox migration

The existing `/v1/transcribe` and `/v1/relay/jobs/transcribe` APIs can route
Local ASR through isolated containers. The operator controls this separately
from the upload-based ASR coordinator. All migration flags default to off.

## Whisper Small and Medium

Set `AI_MODEL_RELAY_ASR_WHISPER_SMALL_SANDBOX=1` or
`AI_MODEL_RELAY_ASR_WHISPER_MEDIUM_SANDBOX=1` to migrate either model. Both flags
can be set together. Set `AI_MODEL_RELAY_ASR_DOCKER` to the absolute Docker
executable path and provision the corresponding immutable child image in the
local Docker inventory. The image IDs come from
`src/asr-whisper-evidence.js`. Each selected model uses its own pin even when
the other model is also enabled. A sandbox failure ends that request without a
host retry. The worker limits media duration to 600 seconds. The API retains
the existing model IDs and transcription response fields.

The saved Local ASR default still takes precedence for automatic selection.
The queued API captures the resolved model at submission in mixed mode. Only
sandbox executions can use owner-scoped running cancellation on that API.
Unselected local models and cloud providers continue through their existing
runtimes.

Both Whisper gates were enabled in the serving Build50 on 1 December 2026.
Two short paired API requests ran in sequence through the shared GPU queue:

- **Whisper Small** completed through `/v1/transcribe`. The queue record and
  the pinned sandbox's success contract confirm CUDA transcription with word
  timestamps. The result recorder retained no word count for this request.
- **Whisper Medium** completed through `/v1/relay/jobs/transcribe` with HTTP
  200. Its response directly confirmed the pinned CUDA image and timestamps
  for 12 words.

Both gates stayed active. The protected ready receipt confirmed an idle queue,
container cleanup, and the existing video and four image-model gates.

## All-model operator configuration

`AI_MODEL_RELAY_ASR_LEGACY_SANDBOX_ENABLED=1` selects the original all-model
sandbox configuration and takes precedence over the per-model switches.
Opted-in requests branch before host probes, Python setup and decoding.

The server must retain the existing shared JobManager GPU lane for local ASR.
`termination_confirmed: false` must quarantine that lane; never convert an
exception or missing result to confirmed termination. The adapter quarantines all
its model workers on uncertain termination, including thrown worker exceptions.
Worker timeout or cancellation waits for client close and independently removes
the named container. Missing close evidence quarantines even when removal appears
successful, because a still-running create client could race later removal.
This remains process-local scheduling, not cross-process GPU isolation or crash
recovery. Orphan container recovery requires supervised operator inspection.

Configure an absolute `AI_MODEL_RELAY_ASR_DOCKER` executable and optionally
`AI_MODEL_RELAY_ASR_TIMEOUT_MS` (default 900000, maximum 1800000).
`AI_MODEL_RELAY_ASR_LEGACY_IMAGES` is a JSON object keyed by the existing model
slug, with one reviewed, independently provisioned image per supported model:

```json
{
  "whisper-small": {
    "provider": "faster-whisper",
    "image_id": "sha256:<64 lowercase hexadecimal digits>",
    "validated_image": "sha256:<same image digest>",
    "cuda_verified": true,
    "word_timestamps_verified": true,
    "cancellation_verified": true
  }
}
```

These fields are trusted operator assertions, not probes. They must only be set
after testing that exact image/model on the intended GPU/driver through the shared
production queue, including cancellation/removal. Missing mappings or mismatched
evidence fail closed. Existing enabled model IDs are retained, including all
Whisper sizes, Qwen3 ASR sizes, and configured Qwen forced aligners. An explicit
model never silently selects another image. Automatic selection uses the saved
default, or the first enabled transcription model; it does not probe host VRAM.
The backend registry admits each selected model only when that model's image and
matching operator evidence are configured. `ready: null` and
`runtime_checked: false` remain visible and do not masquerade as a runtime probe;
admission uses configuration separately. A configured model cannot make an
unconfigured model eligible. Quarantine disables admission for all local models.
The API response retains text, words, model, duration_seconds, local_codex and
provider_details; sandbox/image fields identify the execution path. Host model
paths and debug-log paths are not returned by the sandbox.

Build `sandbox/asr/legacy.Dockerfile` from the repository root with a reviewed
immutable `ASR_BASE_IMAGE` containing all packages, CUDA libraries, ffmpeg, weights
and `/opt/relay/model.json` with the single fixed `provider` value. Whisper uses
`/opt/models/whisper`; Qwen ASR uses `/opt/models/asr` and
`/opt/models/aligner`; align-only images need `/opt/models/aligner`. The Qwen
runner is copied from the existing host implementation to preserve chunked
inference and word timing handling. No packages or weights are downloaded at
runtime. Images and their manifests are trusted code and must be independently
reviewed; client model IDs never select container paths or provider code.

The worker receives a four-byte big-endian JSON byte length, at most 256 KiB of
UTF-8 language/reference settings, then bounded audio bytes over stdin. Reference
text never enters Docker arguments, environment, inspect metadata or logs. The
existing upload coordinator retains its separate PCM/Env ABI. It decodes media
with ffmpeg inside the isolated container. There is no
host decoder, arbitrary command, network, host mount or CPU inference fallback.
Reference text aliases `reference_text`, `referenceText`, `transcript` and `lyrics`
are retained for alignment. Locale and language fields are accepted. Qwen uses
CUDA bfloat16 with fixed 30-second chunks and a 12-second maximum word duration;
CPU offload is not enabled in this migration.

The existing HTTP endpoints retain their global 12 MiB limit for the complete
JSON request body. Base64 requires `4 * ceil(media_bytes / 3)` bytes, so the
effective HTTP media limit is below 9 MiB after allowing for the JSON envelope,
tokens, model/language fields and any reference text. Larger reference text
reduces the remaining audio budget. The adapter/worker's separate 20 MiB limit
applies to Base64-decoded media/container bytes received by that internal capability;
it does not increase what the existing HTTP endpoints accept. Both limits apply,
and this migration changes neither HTTP body parsing nor the global body limit.

Additional sandbox bounds: 10 minutes decoded audio, 8 MiB output, 64 MiB tmpfs,
16 GiB host RAM and two CPUs.
The WAV conversion rejects over-duration input. Container root is read-only,
non-root, without capabilities, and GPU driver access does not enforce VRAM or
GPU-time isolation. Whisper uses CUDA float16. Output is validated only after
confirmed successful exit and cleanup; no partial transcript is published.
The legacy API continues to reject a no-speech result without word timings using
`asr_transcription_missing_timestamps`; the upload coordinator's empty-result
behavior is unchanged.

## Local CUDA startup probe

Relay reads a single ASR probe selector from `AI_MODEL_RELAY_OPERATOR_ASR_GPU_PROBE_ONCE`
on startup. The selector can be a standard model slug or a Qwen diagnostic
selector. The tray consumes this request when it creates the Bridge child.
Set the absolute `AI_MODEL_RELAY_ASR_DOCKER` path to the local Docker CLI. The
packaged app includes the digest-pinned WAV fixture. The standard probe accepts
these six slugs.

- `whisper-small`, `whisper-medium`, `whisper-large-v3`
- `qwen3-asr-0.6b`, `qwen3-asr-1.7b`, `qwen3-forced-aligner-0.6b`

Each slug is pinned to one immutable image from the existing CPU provisioning
receipts. If the Relay GPU lane already has pending work or the scheduler is
full at startup, the probe skips the attempt. Before each worker run, it
checks the fixed local Docker endpoint for any existing Relay containers. It
then requires a single NVIDIA GPU with at most 25% reported utilization and
free VRAM at or above the fixed model floor. The
floor is 3, 5 or 9 GiB for Whisper Small, Medium or Large v3. It is 7024 MiB
for Qwen 0.6B and the forced aligner, and 11024 MiB for Qwen 1.7B.

On Linux and on Windows outside WDDM, a listed compute process blocks the
probe. On Windows, the same device snapshot must identify the active driver
model. WDDM can report desktop and system graphics contexts in its compute
list, so a valid process list alone does not block a probe in that mode.
Unavailable or malformed telemetry blocks the probe on every platform.

The receipt records `gpu_scope: relay_queue_shared_gpu`,
`host_exclusivity: unverified` and `gpu_priority: unverified`. The queue
serializes this probe with other Relay GPU jobs in the same process. The
host checks are snapshots, and other applications or containers can begin
GPU work afterward.

For one combined startup attempt, set `AI_MODEL_RELAY_OPERATOR_MEDIA_GPU_PROBES_ONCE=1`
and configure the absolute paths in `AI_MODEL_RELAY_ASR_DOCKER` and
`AI_MODEL_RELAY_IMAGE_UPSCALE_DOCKER`. Leave the individual ASR, image upscale
and Remotion probe flags unset. If a batch flag and an individual flag are
enabled together, the batch reports `configuration_conflict` and starts no
operator probe. The tray consumes the batch request after starting its Bridge
child.

The batch tries the six fixed ASR models in the order above, followed by the
image-upscale fixture set. Each probe reserves the same Relay GPU lane and
performs its own read-only host and Docker checks. Existing or queued Relay
GPU work takes precedence at each admission. A confirmed model failure leaves
a receipt and permits the next ASR model to be checked. Busy admission,
shutdown, or unconfirmed cleanup ends the batch. The local server log records
each attempted probe and an aggregate receipt with unattempted models marked
`not_run`. The receipt's `publication_approved` stays false.

The batch has a fixed 40-minute deadline. When it expires, Relay requests
cancellation only for the active probe it owns and waits for its cleanup
result. Confirmed cleanup produces `timed_out` and skips the remaining models.
Unconfirmed cleanup produces `quarantined` and retains the Relay GPU slot.
Stopping the Bridge uses the same cancellation path. The deadline bounds the
start of new work. Shutdown readiness still depends on confirmed teardown.

Operator containers use the existing two-CPU cap and Docker CPU shares 128.
CPU shares adjust relative CPU scheduling under load. GPU priority remains
unverified.

The standard probe first checks the exact digest-pinned 5.815-second English WAV,
the expected transcript and positive, bounded word timings. The alignment test
supplies the same fixed sentence as reference. The second run repeats the audio
for 480 seconds and aborts when Docker independently reports that specific
container running. The worker confirms its CLI exited and checks exact-name
container absence separately from removal. Unconfirmed termination quarantines
the shared GPU lane.

The probe reports the model, image and fixture digests with its outcome. A pass
would establish CUDA and word timings for this fixture. The separate
`container_cancelled_and_removed_after_start` field records the second
container's cancellation and removal after Docker observed it running. The
container can reach that state before loading the ASR model or starting an
inference. For all currently provisioned image pins, the probe reports
`inference_cancellation_verified: false`.

An `inference_failed` receipt includes a fixed `failure_reason` for worker
failure or for the rejected backend, language, duration, transcript, word
coverage or timing check. For a worker failure the receipt can also contain an
allowlisted `sandbox_code`, such as `asr_word_timestamps_missing`. These fields
carry categories only. The probe keeps raw transcripts, words, worker messages
and stack traces out of its receipts. The exact normalized comparison remains
part of the fixture.

A startup probe can distinguish `asr_worker_exit_failed` from
`asr_container_out_of_memory` when Docker independently confirms the exact
container ID, image ID, matching nonzero exit status and OOM state. For a CLI
failure, timeout, cancellation or unverifiable Docker state, the receipt keeps
the existing generic category. The worker must still confirm removal before
the queue releases its GPU reservation.

The legacy API gate still requires separate acceptance. German speech accuracy
and sustained long-audio inference also require separate tests. The prior Tiny
upload coordinator experiment is documented in
[`asr-coordinator-e2e.md`](asr-coordinator-e2e.md).

### Qwen ASR and ForcedAligner failure stages

The operator-only [Qwen diagnostics overlay](../sandbox/asr/qwen-diagnostics/Dockerfile)
checks the exact parent worker source hashes and provider manifest before
adding fixed exits. The top-level worker passes through the recognized Qwen
runner exits and discards the runner's stderr. The Relay classifies these
exits only for a reviewed child image with the matching pinned parent.

| Exit status | Receipt category |
|---|---|
| 20 | `asr_qwen_audio_decode_failed` |
| 21 | `asr_qwen_cuda_initialization_failed` |
| 22 | `asr_qwen_runtime_import_failed` |
| 23 | `asr_qwen_model_load_failed` |
| 24 | `asr_qwen_audio_preparation_failed` |
| 25 | `asr_qwen_inference_failed` |
| 26 | `asr_qwen_result_failed` |
| 27 | `asr_qwen_cuda_out_of_memory` |

Run `node sandbox/asr/qwen-diagnostics/build-and-verify-cpu.js` from the
repository root to reproduce the offline build and CPU smoke using the local
images in the Qwen provisioning receipts. The harness requires `runc` and
uses the local Docker CLI. Set `ASR_PROVISION_DOCKER` to an absolute executable
path if needed. The harness normalizes the build context to LF, checks each
parent tag against its immutable ID before and after the build, and checks
the parent layer prefix and inherited runtime configuration. It creates
unique local child tags and prints the receipt after all three tests pass.

The [CPU overlay receipt](../sandbox/asr/qwen-diagnostics/cpu-overlay.receipt.json)
identifies the verified children for Qwen ASR 0.6B, ForcedAligner 0.6B and Qwen
ASR 1.7B. All three passed source hash, model inventory, model load, framed
settings and FFmpeg decode checks in CPU-only containers. The actual legacy
entrypoint returned exit 20 for invalid synthetic media. The verifier
confirmed each container's removal and every CLI client's closure. The
receipt records the pinned input hashes and ordered layers. Image IDs may
vary on rebuilds because Docker image metadata includes build timestamps.

For a protected one-shot Bridge launch, set
`AI_MODEL_RELAY_OPERATOR_ASR_GPU_PROBE_ONCE` to one of these exact selectors.

- `qwen-diagnostics:qwen3-asr-0.6b`
- `qwen-diagnostics:qwen3-forced-aligner-0.6b`
- `qwen-diagnostics:qwen3-asr-1.7b`

Use the reviewed build containing the diagnostic pins and set
`AI_MODEL_RELAY_ASR_DOCKER` to the absolute path of the local Docker CLI.
Verify the receipt's exact child is present on that Docker engine before
launching it, and leave the other startup probe flags unset for this run.
The tray consumes the selector when it creates the Bridge child. Plain model
slugs and the combined media batch keep their standard ASR images and checks.

The diagnostic probe holds the same Relay GPU queue reservation and applies
the same preflight limits as the standard probe, including 7024 MiB minimum
free VRAM for both 0.6B models and 11024 MiB for ASR 1.7B. It runs only the
short speech fixture. A missing or mismatched pin stops the attempt without
falling back to the base image. Check the local `Operator ASR hardware probe.`
receipt for `probe_mode: qwen_diagnostics`, the exact parent and child IDs,
`termination_confirmed`, and either `cuda_word_timestamps` or the reported
failure category. Unconfirmed cleanup quarantines the GPU lane. A passing
diagnostic receipt leaves all cancellation checks and `activation_approved`
false. CUDA inference, cancellation during inference and legacy HTTP
admission still require their corresponding real evidence.

Run the overlay unit tests with
`python -B sandbox/asr/qwen-diagnostics/test_instrument_workers.py`.

#### Build46 Qwen ASR 0.6B hardware result

On 2026-12-01 at 05:34 UTC, the protected Build46 launch ran
`qwen-diagnostics:qwen3-asr-0.6b` once through the shared Relay GPU queue on
the CPU-verified child image from the overlay receipt. The worker completed
and returned the expected normalized English transcript and word timings
within the fixture's bounds. The normalized timing words failed to match
the full reference, so the receipt recorded `outcome: inference_failed` and
`failure_reason: word_coverage_mismatch`. The receipt contains only the
category, so it cannot identify the differing words.

Offline checks of the pinned processor and fixture found that ordinary English
tokenization produces the expected 12 tokens. The model's timestamp grid is
80 ms. The processor allows equal start and end values, and the Qwen runner
drops spans with no positive duration. With the fixture's reference, a synthetic
collapsed span at each tested token caused the same coverage failure. A separator
that the processor strips can also merge tokens that the fixture comparison
separates. The Build46 receipt cannot distinguish these causes.

Qwen diagnostic receipts in builds with the updated probe attach a
`word_coverage` object to coverage failures. It records counts for reference
tokens, timed tokens and timing entries, plus whether the normalized
alphanumeric sequence is identical after removing spaces. A matching sequence
indicates a token boundary difference. The exact acceptance comparison still
applies because a combined timing interval cannot establish each word's timing.

Termination was confirmed, and a separate Docker inventory found no container
referencing the diagnostic image. The operator then restored Build46 normal
startup with the same five stores, storage budget, settings and saved pairings.
The diagnostic result leaves `cuda_word_timestamps`,
`inference_cancellation_verified` and `activation_approved` false.

#### Build48 Qwen ASR 0.6B hardware result

On 2026-12-01 at 06:16 UTC, Build48 ran the same Qwen image and fixture
through the shared Relay GPU queue. The receipt recorded
`word_coverage_mismatch` with 12 reference tokens, 11 timed tokens and 11
timing entries. `same_alphanumeric_sequence: false` confirms that the
discrepancy persists after removing word boundaries. Termination and
container cleanup were confirmed, and Build48 returned to normal operation.
The model's activation remains unapproved.

The Build48 receipt lacks the raw alignment counts. A separate offline CPU
run reproduced its 12-to-11 signature with the same speech fixture, locked
0.6B weights and `qwen-asr` 0.0.6. Both ASR and direct forced alignment returned
all 12 words before filtering, including one entry with identical start and
end times. In the standalone ForcedAligner, all 12 model endpoint pairs were
positive before Qwen's `fix_timestamp` enforced chronological order. That
step collapsed token index 6, counting from zero. The ASR runner drops such
entries and reports 11 timings.

Re-aligning with 40, 120 and 200 ms of leading silence left 11, 10 and 9
positive intervals in the original audio. Re-aligning the original waveform
around the gap with three or five words of context recovered positive ordered
intervals within the untouched neighbors, with an endpoint shift of up to
200 ms for previously timed words in the window. Slowing the full waveform
by factors of 1.25 or 1.5 and mapping the resulting model predictions back to
the original time axis recovered all 12 positive, non-overlapping intervals
with shifts up to 160 ms. A factor of 2 left only eight valid intervals.

Both CPU-only runs used the pinned images and confirmed container removal.
The recovery results cover one fixture. Confirming the mechanism behind the
Build48 observation on CUDA would require pre-filter counts from a queued run.

The [alignment retry image recipe](../sandbox/asr/qwen-alignment-retry/Dockerfile)
builds offline from a verified local Qwen diagnostics child. It checks the
diagnostic runner's hash and keeps the legacy request and response shape.
ASR and standalone alignment can each attempt one new ForcedAligner inference
per request for a single interior zero-length span. The retry uses the affected
word and its two neighbors, up to 256 characters and three seconds of original
audio. The returned intervals must match the original words, remain positive,
ordered and within the source and untouched neighbors, and move nearby existing
endpoints by at most 200 ms. The retry translates measured intervals by the
audio slice offset. If these conditions fail, the worker reports a result
failure. Select the retry image with the suffix described below.

An offline CPU integration check passed genuine first-pass Qwen results to
both patched worker paths. Each path ran its own ForcedAligner retry on 23,040
original samples (1.44 seconds) and returned all 12 words with positive,
non-overlapping source intervals. The verifier confirmed container removal.

The existing offline builder and CPU verifier can build these candidates with
`node sandbox/asr/qwen-diagnostics/build-and-verify-cpu.js alignment-retry`.
It checks the diagnostics parent identities before and after the builds and
verifies the children on CPU. The [child image receipt](../sandbox/asr/qwen-alignment-retry/cpu-overlay.receipt.json)
records the immutable IDs from recipe commit `487127e` and confirms container
cleanup for both images.

Use the existing one-shot setting `AI_MODEL_RELAY_OPERATOR_ASR_GPU_PROBE_ONCE`
with `qwen-diagnostics:qwen3-asr-0.6b:alignment-retry` or
`qwen-diagnostics:qwen3-forced-aligner-0.6b:alignment-retry` for the pinned retry
images. These selectors use the existing shared GPU queue and capacity floor.
The recorded `parent_image_id` identifies the immediate diagnostics parent, and
`alignment_retry: true` identifies the retry image variant.

On 1 December 2026, Build51 ran both pinned retry images in sequence through
the shared GPU queue. Qwen ASR 0.6B passed at 10:07:19 UTC and ForcedAligner
0.6B passed at 10:09:56 UTC. Both passed the fixed fixture's CUDA word timing
and reference coverage checks. The receipts identify the image variant and
contain no separate count of retry calls within the worker. Container cleanup
was confirmed for both runs. Build51 returned to normal service with the two
Whisper, video and four image-model gates verified.

### Qwen inference cancellation and per-model migration

The operator probe uses the same fixed speech fixture for the word-timing
check and a second inference that it cancels. Build the evidence children
from the pinned retry images with
`node sandbox/asr/qwen-diagnostics/build-and-verify-cpu.js inference-evidence`.
Both children built from recipe commit `daec768` passed the offline CPU smoke
and container cleanup checks. The existing one-shot setting selects these
pinned images with `qwen-evidence:qwen3-asr-0.6b` and
`qwen-evidence:qwen3-forced-aligner-0.6b`.
[CPU build receipt](../sandbox/asr/qwen-inference-evidence/cpu-overlay.receipt.json)

During the cancellation run only, the worker synchronizes CUDA device 0 after
the first decoder layer finishes. It emits a token-bound marker, then holds
the unfinished inference for up to 15 seconds. The owner-scoped queue abort
must produce Docker exit 137, empty result output and confirmed container
removal. The marker establishes completed CUDA decoder work before the abort.
It records no kernel sampling at the instant of cancellation.

On 1 December 2026 at 10:54:14 UTC, Build53 verified CUDA word timings and
inference cancellation for the pinned Qwen ASR 0.6B evidence image. The queue
confirmed termination and container cleanup. That receipt qualifies the exact
image for opt-in serving. At 10:55:21 UTC the ForcedAligner probe stopped at
the GPU preflight with `operator_gpu_device_active`, before inference. Its
inference-cancellation evidence is still pending. Build53 returned to normal
service after both probe attempts.

The per-model flags are `AI_MODEL_RELAY_ASR_QWEN_06B_SANDBOX` and
`AI_MODEL_RELAY_ASR_QWEN_ALIGNER_06B_SANDBOX`. The explicit model path requires
reviewed CUDA word timing and inference cancellation evidence for its exact
serving image. Both flags default to off. Selecting a model before its
evidence is pinned fails closed through the existing API. ForcedAligner uses
the existing configured model entry and still requires reference text and a
language or locale.

On 1 December 2026, Build54 enabled only the Qwen ASR 0.6B sandbox gate. One
paired `POST /v1/transcribe` request completed through the shared GPU queue
with HTTP 200 and 12 valid CUDA word timestamps from the pinned image. The
queue returned to idle and the worker container was removed. The ForcedAligner
sandbox gate remained off. A later ForcedAligner capacity check returned
`operator_gpu_device_active` again, so Build54 continued serving without a
ForcedAligner probe or restart.

### Cancellation during Whisper inference

The currently pinned Whisper images write the transcript only after the
segment iterator finishes. Their legacy entrypoint discards the Whisper
worker's stderr. Docker's `running` state can precede audio decoding, model
loading and CUDA execution. Host GPU utilization cannot attribute progress to
this worker, and the per-process `nvidia-smi pmon` command has limited bare-metal
Linux support. [NVIDIA System Management Interface](https://docs.nvidia.com/deploy/nvidia-smi/index.html#process-monitoring)

The [Whisper evidence overlay](../sandbox/asr/whisper-evidence/Dockerfile) keeps
the legacy entrypoint and transcriber. The build checks their exact original
SHA-256 hashes before inserting two operator-only stderr events. The first
event follows the first decoded CUDA speech segment of the 480-second
fixture. The second follows exhaustion of the segment generator and
precedes transcript serialization. The Relay parser accepts bounded,
complete frames carrying a per-invocation token. It records no token or raw
stderr. The pinned faster-whisper version performs generation inside the
segment iterator. [faster-whisper v1.2.1](https://github.com/SYSTRAN/faster-whisper/blob/v1.2.1/faster_whisper/transcribe.py#L1036-L1301)

For each model, build the overlay offline from its reviewed image. Confirm
that the local parent tag resolves to the model's existing image ID before
and after the build and that its layers are the prefix of the child image's
layers. Record the parent and child image IDs, build recipe and installer
hashes, and the hashes of both generated workers. Review those records and
run a CPU smoke check of the child before pinning its model, child image ID
and parent image ID in `WHISPER_EVIDENCE_IMAGES` in
`src/asr-whisper-evidence.js`. An offline build uses
`docker build --network none --pull=false --platform linux/amd64` with
`--build-arg ASR_WHISPER_PARENT_TAG=<verified-local-tag>` and the
`sandbox/asr/whisper-evidence` context. The CPU-only build and verification
for Small and Medium recorded immutable child IDs, matched parent layers,
worker and model hashes, framing, WAV and MP3 decoding, and confirmed
container removal. The explicit `whisper-evidence:whisper-small` and
`whisper-evidence:whisper-medium` probe selectors use the pinned children. The
normal probe selectors and batch use the original images. Missing or
mismatched child pins fail closed.
[CPU overlay receipt](../sandbox/asr/whisper-evidence/cpu-overlay.receipt.json)

The receipt references the exact CPU script components. Concatenate the
overlay checks and the base verifier in that order using their Git blob
bytes to reproduce the recorded script hash. The read-only Docker inspect
capture records the immutable IDs and full ordered layer digests for both
parents and both child images. [CPU overlay checks](../sandbox/asr/whisper-evidence/cpu-overlay-checks.py),
[base CPU verifier](../sandbox/asr/provision-whisper-small/verify-cpu.py),
[Docker layer capture](../sandbox/asr/whisper-evidence/cpu-overlay-layer-inspect.json)

The instrumented probe runs both fixtures on the pinned child image in
the shared `JobManager` GPU lane. It checks the ID and image of its exact
container, and on receipt of decoded speech progress asks the owner-scoped
queue cancellation path to abort the job. The worker sends `SIGKILL` to
that container ID. The attach client must close with status 137 and the
independent Docker inspect must confirm exit 137 with `OOMKilled: false`.
Any received completion frame or transcript bytes invalidate the evidence.
Exact-name absence is checked after removal. Unconfirmed termination
quarantines the lane. The test with a simulated Docker CLI checks that
the next queued GPU job starts only after confirmed teardown.
[Docker container kill](https://docs.docker.com/reference/cli/docker/container/kill/)

The Build49 shared-queue probes passed for Small and Medium on 1 December
2026. Each run verified CUDA word timestamps, observed inference progress
before cancellation and confirmed container removal before releasing the
queue. The startup receipts report `activation_approved: false`. Serving
through the pinned images requires the per-model flags above.

Mock regression tests: `node test/asr-legacy-sandbox.test.js`,
`node test/asr-sandbox.test.js`, `node --test test/asr-legacy-operator-probe.test.js`,
and the existing ASR/coordinator suites.
Framing-only Python checks: `python -B sandbox/asr/test_legacy_asr.py`.
Registry/HTTP regression: `node test/asr-sandbox-relay-route.test.js` uses the real
registry, adapter and local server route with an injected non-GPU worker.
These tests do not establish runtime dependency compatibility, model accuracy,
format coverage, GPU capacity or cancellation behavior on real hardware.

# Optional upload-based CUDA ASR coordinator

`src/asr-coordinator-routes.js` supplies `createAsrRoutes`, connected to the server
as an optional, disabled-by-default route. It does not change the synchronous ASR API or `/jobs/transcribe`.
It never calls host Python, a host ASR provider, a CLI model or a CPU fallback.
The sandbox is disabled by default. A separate isolated real HTTP/CUDA experiment
passed with one pinned Whisper-tiny image; see
[`asr-coordinator-e2e.md`](asr-coordinator-e2e.md). It did not activate the running
relay or change its settings.

Integration supplies the existing authenticated `requirePairing` and `security`
helpers, the shared process `jobManager`, `renderUploads.blenderUploads`, the
same `RenderStorageBudget` used by uploads and every artifact store, a separate
private `config.artifactRoot`, and `getStorageSettings`. The ledger initializer
must await every configured store's `initializeStorage()` before admission.
Call `close()` during shutdown before closing the upload capability.

Configuration requires `enabled`, an absolute `dockerExecutable`, a local
immutable `imageId`, `artifactRoot`, and `artifactPrivateRootConfirmed: true`.
`asrConfigFromEnv()` maps the `AI_MODEL_RELAY_ASR_` variables:

- `SANDBOX_ENABLED=1`, `DOCKER`, `IMAGE`, optional `TIMEOUT_MS` (15 minutes
  default, 30 minutes maximum).
- `ARTIFACT_ROOT`, `ARTIFACT_PRIVATE_ROOT_CONFIRMED=1`.
- `VALIDATED_IMAGE` equal to `IMAGE`, `CUDA_VERIFIED=1`,
  `WORD_TIMESTAMPS_VERIFIED=1`, `CANCELLATION_VERIFIED=1`.

The last three fields are trusted operator assertions, **not runtime probes**.
Set them only after independent tests of the exact baked model/image on the
intended driver and GPU, including cancellation and forced container removal.
Revalidate after changing the image, model or host GPU/driver. Configuration alone
does not demonstrate CUDA execution or model availability. There is no model
download, automatic installer, host mount, network or GPU-memory isolation.

After creating and completing a normal `/v1/relay/render/uploads` upload, submit:

```json
{
  "request_id": "my-asr-1",
  "payload": {
    "upload_id": "server-generated-upload-uuid",
    "source_mime_type": "audio/wav",
    "language": "de"
  }
}
```

`POST /v1/relay/jobs/asr` returns 202 with `job.status_url` and `job.cancel_url`.
GET the status URL; DELETE it or POST the cancel URL to request cancellation.
Authenticated GET downloads become available as `artifacts/json` and
`artifacts/srt` after successful termination, validation and both publications.
Failed jobs expose a bounded `job.code`. Worker failures can report values
such as `asr_timeout`. Unrecognized worker codes become `asr_sandbox_failed`,
and coordinator artifact validation failures report `asr_artifact_invalid`.
Downloads have a 30-second socket idle timeout. Shutdown tracks pending reader
openings and closes late or active readers before closing artifact storage.
All requests use canonical paired `Origin` and `X-Alorbach-Bridge-Token` headers;
query parameters, arbitrary fields, device/model/path/URL options and uploads
owned by another pairing credential are rejected. Idempotency is scoped to
origin, credential fingerprint and request ID. Repeating a normalized payload
returns the same job; changed payloads return 409.
While the route remains enabled, identical owner-bound retries still return
202 with the original job ID after a storage fault, allowing recovery of a lost
202 response without another upload pin or GPU job. Changed payloads retain 409;
new requests remain unavailable. Authentication and the 16 KiB JSON body limit
also apply to these retries. Fully disabling the route rejects submissions and
legacy cancellation with 503 before reading their bodies.

Both complete output reservations are charged to the shared ledger before CUDA
starts. Separate persisted worker markers guard both outputs. Source uploads
remain pinned while queued or running. Unconfirmed worker termination retains
both markers, the upload lease and the global GPU lane; it publishes no download
and requires supervised recovery. A process crash leaves exclusive store locks
and worker markers which block normal restart. An operator must independently
establish that every orphaned `relay-asr-*` container has stopped before repairing
these records. Never clear locks because a timer elapsed or a PID disappeared.
Idempotency/status maps are process-local and expire with job retention; this is
not a persistent restartable job queue or a cross-process GPU scheduler.
Storage cleanup faults disable admissions and downloads while authenticated job
status and cancellation remain available.

Only mono 16 kHz signed 16-bit PCM WAV is accepted by the existing worker. The
MIME field is an admission contract; actual WAV metadata/sample checks happen
inside the container. MP3, video, stereo and arbitrary sample rates are unsupported.
Input is limited to 20 MiB and ten minutes, and each output to 8 MiB. JSON contains
text, detected language, duration, segments and word timestamps. SRT uses one cue
per validated word, with the exact JSON timing pair rounded to milliseconds;
sentence alignment/grouping is not supplied. No-speech output has empty words
and a single newline in SRT. Output is bounded batch data, not live transcription.

Validation performed locally: `node test/asr-coordinator-routes.test.js`,
`node test/asr-coordinator-lifecycle.test.js` and
`node test/asr-sandbox.test.js` use injected workers/fake Docker processes. They
cover owner isolation, idempotency, source pins, output gating, validated timing
pairs, cancellation and quarantine. Hardware inventory on 2026-11-29 reported
RTX 3060, driver 617.14, 12 GiB VRAM. The initial implementation had no provisioned
ASR image. A later isolated experiment provisioned a locked image and verified
real HTTP transcription and cancellation as recorded in the linked E2E report.
That evidence covers a short synthesized English fixture, not general accuracy
or all supported languages and input limits. Follow
`docs/asr-sandbox.md` for the manually provisioned offline image contract.

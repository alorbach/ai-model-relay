# Isolated real ASR coordinator HTTP validation

On 2026-11-29 the separate operator smoke
[`scripts/asr-coordinator-smoke.js`](../scripts/asr-coordinator-smoke.js) passed
with local image
`sha256:9050d09204aaab04163b536993e3c185049bd7237c62add51959d1c5e4095904`.
Machine-readable evidence is in
[`asr-coordinator-smoke-result.json`](../asr-coordinator-smoke-result.json).
The pinned image/model provisioning and standalone worker checks are documented
separately in [`asr-provision-report.md`](../asr-provision-report.md).

The test started its own loopback HTTP server on an ephemeral port, generated
private pairing credentials, and used the real upload store, ASR routes,
JobManager, shared budget, artifact store, sandbox adapter and local Docker.
The spawn observer recorded process/container lifecycle without replacing Docker
or inference. A new temporary state directory containing an empty state file was
selected before importing relay modules. The running relay, its configuration,
user state, host ASR and server.js were not changed.

The 5.815-second locally synthesized English WAV was normalized to a minimal PCM
WAV header without changing the samples. Its HTTP input hash is
`e289fb1914a2b48fef94f89611097fb4ea93a14d3dec19c8b2393bcf8130fb37`.
This differs from the original fixture file hash because its header was replaced.

The real HTTP flow verified:

- Header authentication rejects an invalid token; another paired credential
  cannot consume the upload, read the job or download its outputs.
- Completed authenticated upload, POST 202, idempotent replay, changed-payload
  409 and polling through confirmed completion.
- CUDA transcription produced 12 words and two segments. The normalized text
  matched the fixture reference exactly. JSON and SRT downloads matched their
  advertised sizes and SHA256 hashes; JSON's SRT matched the separate SRT bytes.
- Reducing the shared storage budget still admitted the HTTP request with 202;
  the queued job then reached `status: failed`, `code: asr_artifact_quota` before
  any additional Docker container/GPU execution. Uploads and the separate
  artifact root used one ledger.
- An uploaded 480-second repeated fixture started a real container. Independent
  Docker inspect confirmed `Running: true`; the source upload remained pinned.
  HTTP DELETE then produced `cancelled`, `termination_confirmed: true`, and no
  artifacts. The GPU lane was free afterwards.
- Exact-name Docker inventories confirmed removal of both test containers.
  Every observed Docker CLI child exited, both upload leases were released,
  and the isolated state/storage root was removed after orderly shutdown.

Smoke cleanup runs independent phases even after a coordinator/store close
failure: stop/observe its Docker CLI children, force-remove only its generated
container names, independently check exact-name absence, then close uploads when
worker termination is established. Root deletion requires every close and
termination check to succeed. Otherwise the failure report persists, storage
and remaining locks are retained for supervised recovery, and the command fails.
`node test/asr-coordinator-smoke.test.js` injects close/child/container failures
and rejects empty, odd-length and truncated PCM sample chunks before execution.
The outer temporary-root guard starts immediately after root creation and covers
state setup, module imports and HTTP listen failures. Its deletion check requires
the generated root directly beneath the OS temporary directory and refuses
symlinks or unrelated paths. Runtime cleanup owns the root once execution begins;
the early guard cannot delete storage retained for supervised recovery.
Before creating a root or writing any report, the smoke rejects fixture/report
path collisions using normalized paths, canonical realpaths and existing file
identity, including hardlink and symlink aliases.

This is evidence for the exact image and host used in the experiment. The host
worker evidence records RTX 3060, driver 617.14 and 12 GiB VRAM. The experiment
does not establish general recognition accuracy, human speech or other-language
quality, maximum-duration successful transcription, crash recovery, cross-process
GPU scheduling, per-job VRAM isolation or production service activation. The long
fixture was used for cancellation, not a successful long transcription.
Clients must currently supply mono signed PCM16 WAV at 16 kHz, no more than
20 MiB and ten minutes; there is no automatic media conversion. German
recognition quality of this Tiny model remains unproven. Existing host ASR
endpoints remain available with their existing behavior; this experiment does
not replace or reroute them.

Reproduce explicitly with absolute arguments:

```powershell
node scripts/asr-coordinator-smoke.js `
  'C:\Program Files\Docker\Docker\resources\bin\docker.exe' `
  'sha256:9050d09204aaab04163b536993e3c185049bd7237c62add51959d1c5e4095904' `
  'D:\git\alorbach\ai-model-relay\asr-provision-smoke.wav' `
  'D:\git\alorbach\ai-model-relay\asr-coordinator-smoke-result.json'
```

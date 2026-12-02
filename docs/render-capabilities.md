# Render tool capabilities

`GET /v1/relay/render/capabilities` reports bounded, read-only host detection for rendering and media tools. It requires the existing paired origin and its pairing token, including for local callers. Query parameters, executable paths from requests, and pairing tokens in URLs are rejected.

For example, in PowerShell:

```powershell
curl.exe --fail-with-body 'http://127.0.0.1:8765/v1/relay/render/capabilities' -H 'Origin: http://127.0.0.1:8787' -H 'X-Alorbach-Bridge-Token: <pairing-token>'
```

The response has `success: true`, `checked_at`, `cache_ttl_ms: 15000`, and `evidence: "host_detection_only"`, plus these sections:

| Section | Evidence reported | Limits of that evidence |
| --- | --- | --- |
| `blender` | Version from the operator-configured executable, using factory startup | No automatic portable-install search; `execution_ready: false`; no render or sandbox test |
| `node` | Version from the operator-configured executable or absolute PATH entry | Does not establish Remotion project compatibility |
| `remotion` | Presence/version of `node_modules/@remotion/renderer/package.json` under an operator-configured project | No project code, npm install, composition, Chromium or rendering executed; `execution_ready: false` |
| `ffmpeg` | Version and `nvenc.listed_encoders` from FFmpeg's encoder list | Listing NVENC does not validate the NVIDIA driver or an encode; `encode_validated: false`. PATH detection alone does not configure the encode endpoint |
| `asr` | WhisperX/faster-whisper package discovery and distribution versions using the configured Relay-ASR virtual environment's Python | Isolated Python module discovery only; packages are not imported, models are not loaded, CUDA/inference are not validated |
| `upscale` | Sanitized model install/checksum/checkout booleans and `cached_ready` from the existing local-upscale driver cache | Existing cached evidence, possibly unknown/stale; `job_validated: false`; no weight hashing or new runtime probe performed here |
| `gpu` | GPU name, driver version, total/free VRAM in MiB from nvidia-smi | Memory is a point-in-time snapshot, not a reservation; `cuda_execution_validated: false` |

The top-level `sandbox` reports `available: false`, `validated: false`. Detecting tools does not enable Blender/Remotion execution or establish isolation for uploaded code. A tool may report `not_configured`, `probe_failed`, `probe_timeout` or `probe_output_limit`; missing tools do not make the overall response fail. A valid version probe reports `state: "detected"`.

Paths and raw process output are omitted. Each child-process probe uses fixed arguments, no shell, a two-second deadline and a 64 KiB stdout ceiling. Probes run concurrently; concurrent HTTP callers share one pending snapshot. Results are cached for 15 seconds, without a request-controlled refresh option. GPU memory may change during that interval. This endpoint does not install packages, fetch models or start inference/render/encode jobs.

## Operator configuration

Set environment variables before starting the Relay and restart it after changes. Explicit executable paths must be absolute files; Windows requires `.exe`. An invalid explicit path is not silently replaced by a PATH result.

| Variable | Purpose |
| --- | --- |
| `AI_MODEL_RELAY_BLENDER_PATH` | Exact Blender executable, including a portable installation. No filesystem search or PATH fallback is performed for Blender |
| `AI_MODEL_RELAY_NODE_PATH` | Optional Node executable; otherwise detect `node`/`node.exe` on absolute PATH entries |
| `AI_MODEL_RELAY_REMOTION_ROOT` | Optional absolute project root; only the installed renderer package manifest is inspected |
| `AI_MODEL_RELAY_FFMPEG_PATH` | Host executable for FFmpeg version and NVENC encoder detection. The probe searches PATH by default. Encode jobs run FFmpeg inside the [configured sandbox](encode-coordinator.md). |
| `AI_MODEL_RELAY_NVIDIA_SMI` | Optional exact nvidia-smi executable; otherwise detect it on absolute PATH entries |

WhisperX/faster-whisper inspection uses the existing configured Relay-ASR virtual environment (`ALORBACH_ASR_VENV` or the saved Local ASR settings), not an arbitrary global Python installation. Configure and install that environment through the existing Local ASR workflow. Installing WhisperX alone does not add a WhisperX transcription backend.

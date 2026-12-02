# Encode execution policy

`POST /v1/relay/jobs/encode` and `POST /v1/relay/jobs/encode/cancel` are disabled by default. The optional [isolated coordinator](encode-coordinator.md) requires a locally configured, validated immutable sandbox image and private storage. While disabled, paired requests receive HTTP 503 with `code: "sandbox_backend_unavailable"` before the upload body is read. Send the pairing token only in the `X-Alorbach-Bridge-Token` header; query tokens are rejected.

There is no environment variable, executable path, or injected local runner that enables host encoding through these routes. Installing FFmpeg or detecting NVENC does not enable them. Existing chat, ASR, image, upscale and music endpoints retain their prior behavior; this policy is scoped to the new encode endpoints.

The production coordinator uses a separate verifier container. Its current limits and test evidence are documented in the [encode coordinator guide](encode-coordinator.md). The [host-worker contract](render-file-encode.md) is archived for its original NVENC smoke evidence.

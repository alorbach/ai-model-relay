# Encode execution policy

`POST /v1/relay/jobs/encode` and `POST /v1/relay/jobs/encode/cancel` are disabled by default. The optional [isolated coordinator](encode-coordinator.md) requires a locally configured, validated immutable sandbox image and private storage. While disabled, paired requests receive HTTP 503 with `code: "sandbox_backend_unavailable"` before the upload body is read. Send the pairing token only in the `X-Alorbach-Bridge-Token` header; query tokens are rejected.

There is no environment variable, executable path, or injected local runner that enables host encoding through these routes. Installing FFmpeg or detecting NVENC does not enable them. Existing chat, ASR, image, upscale and music endpoints retain their prior behavior; this policy is scoped to the new encode endpoints.

## Internal components

`src/local-encode.js` remains an internal, unconnected native host-worker prototype with fixed H.264/HEVC NVENC presets, bounded media sizes, timeout/cancellation and temporary-workspace cleanup. Its tests use mocked processes. It does not provide an operating-system sandbox and must not be connected to the new HTTP encode route. Its exported API is an internal programming interface, not an enabled service feature.

`src/render-file-encode.js` is likewise an unconnected file-worker component. Neither worker establishes isolation. File staging and read-only capability detection do not establish a sandbox backend or authorize execution.

The isolated coordinator uses a separate verifier container and requires operator attestation for the exact tested image. Its current source and output limits and test evidence are documented in [Encode HTTP coordinator](encode-coordinator.md). There is no host fallback or encode provider card/status-page test button.

See [Render tool capabilities](render-capabilities.md), [file-based worker contract](render-file-encode.md), and [integration status](render-integration-status.md) for the separate evidence and remaining integration work.

# Encode execution policy

`POST /v1/relay/jobs/encode` and `POST /v1/relay/jobs/encode/cancel` are disabled until an isolated sandbox backend is connected and validated. Paired requests receive HTTP 503 with `code: "sandbox_backend_unavailable"`, for both JSON and binary requests, before reading the upload body or admitting a job. All rejection paths close the connection so unconsumed uploads are not reused, including failed pairing and forbidden query tokens. Send the pairing token only in the `X-Alorbach-Bridge-Token` header; a `bridge_token` URL parameter is rejected with HTTP 400 without echoing its value.

There is no environment variable, executable path, or injected local runner that enables host encoding through these routes. Installing FFmpeg or detecting NVENC does not enable them. Existing chat, ASR, image, upscale and music endpoints retain their prior behavior; this policy is scoped to the new encode endpoints.

## Internal components

`src/local-encode.js` remains an internal, unconnected native host-worker prototype with fixed H.264/HEVC NVENC presets, bounded media sizes, timeout/cancellation and temporary-workspace cleanup. Its tests use mocked processes. It does not provide an operating-system sandbox and must not be connected to the new HTTP encode route. Its exported API is an internal programming interface, not an enabled service feature.

`src/render-file-encode.js` is likewise an unconnected file-worker component. Neither worker establishes isolation. File staging and read-only capability detection do not establish a sandbox backend or authorize execution.

Sandbox integration must provide an isolated execution boundary and validate the complete upload, execution, cancellation, publication and cleanup flow before enabling new render/encode submission. There is currently no working sandbox render/encode HTTP backend, no host fallback and no new encode provider card or status-page test button.

See [Render tool capabilities](render-capabilities.md), [file-based worker contract](render-file-encode.md), and [integration status](render-integration-status.md) for the separate evidence and remaining integration work.

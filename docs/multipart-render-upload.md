# Multipart render upload adapter

`POST /v1/relay/render/uploads/multipart` uses `src/multipart-render-upload.js` as a bounded multipart reader within the existing authenticated upload controller. It uses that controller's private store and shared budget; it does not execute uploaded files or accept filesystem roots from clients.

## Controller contract

After the existing upload controller has rejected query parameters, noncanonical paths and origins, validated header-only pairing, derived the credential fingerprint principal, and admitted the request under its concurrency/deadline limits, call:

```js
const { receiveMultipartUpload } = require('./multipart-render-upload');
const upload = await receiveMultipartUpload({
  req,
  store, // Existing private shared-budget RenderUploadStore; never client input.
  owner: { origin, principal }, // Existing authenticated server-derived binding.
  signal: abortController.signal,
});
```

`parseMultipartRequest(req)` is also exported for early header validation before opening storage. It validates the multipart boundary, a positive exact decimal `Content-Length`, and absence of transfer encoding. Invalid framing throws `INVALID_ARGUMENT`, compatible with the existing controller's generic HTTP 400 response. Store quota and hash errors retain their existing codes. Do not expose raw errors or filesystem paths in responses.

The controller must abort the request stream on timeout and abort the signal on request/response disconnect. Aborting only the signal cannot interrupt an outstanding read from a silent transport. Keep the deadline active through ingestion and coordinate shutdown with active requests before closing the shared store. Finalization uses the existing store's whole-file scan; that filesystem operation cannot be forcibly interrupted by an AbortSignal. A disconnect observed during finalization is checked when it returns and the upload is then removed. Authentication, preflight, origin exposure, admission and HTTP response formatting remain the controller's responsibility.

The returned snapshot is finalized and owned by the same pairing credential/origin as chunk uploads. It can be used through existing staging status, delete and internal render input capabilities. There is no automatic render submission.

See [the isolated lifecycle helper and shutdown integration order](multipart-upload-shutdown-integration.md) for registration before storage initialization, cancellation of silent requests and draining cleanup before closing the private store.

## Multipart profile

The request contains exactly two ordered parts:

1. `metadata`: JSON text, at most 4 KiB, with exactly `total_bytes` (positive safe integer) and `sha256` (64 lowercase hex characters). Optional part Content-Type is `application/json`.
2. `file`: exactly `total_bytes` binary bytes, with part Content-Type `application/octet-stream`. A simple quoted filename label is optional and is discarded immediately; it never becomes a path or stored metadata.

The first part must use `Content-Disposition: form-data; name="metadata"`. The file part must use `Content-Disposition: form-data; name="file"`, optionally followed by `; filename="blob"` or another simple ASCII label. Unknown, folded or duplicate part headers, `filename*`, extra fields, preambles and epilogues are rejected. The final boundary may have one trailing CRLF or none. Part headers are bounded to 4 KiB each, boundaries to 70 characters, and nonpayload envelope bytes to 16 KiB.

The binary part is consumed according to the declared byte count, then checked against the exact closing boundary. Payload bytes containing boundary-like strings are therefore preserved. Multipart implementations that insert other parts or framing within those declared binary bytes will fail the final framing/hash checks.

Browser example (the browser supplies Content-Type and Content-Length):

```js
const form = new FormData();
form.append('metadata', JSON.stringify({ total_bytes: file.size, sha256 }));
form.append('file', new Blob([file], { type: 'application/octet-stream' }), 'blob');
// Send form to the controller's multipart route with the paired bridge header.
```

Compute the whole-file SHA-256 before upload. The example does not specify a URL because route registration belongs to the integrating controller. This adapter requires Content-Length and rejects chunked transfer encoding. Use the existing resumable chunk protocol when the client cannot provide known-length multipart framing, needs retries/resume, or exceeds the configured chunk-count limit.

## Memory, integrity and cleanup

The adapter parses bounded metadata and reserves the full declared payload in the existing owner/shared-budget store before reading the file part. Store file, principal, upload-count, chunk-count and shared quota checks still apply. Each binary chunk is at most 1 MiB; it is hashed and then passed to `putChunk()`. Each store write is awaited before consuming the next chunk, preserving transport backpressure. Parser memory is bounded by one current transport chunk, one 1-MiB payload chunk, and small fixed header/metadata buffers, independent of file size. Upstream transport buffering remains governed by its stream high-water mark. The adapter does not buffer a complete file or a 32-MiB store chunk.

Internal 1-MiB chunks mean the default 65,536 store chunk limit permits up to 64 GiB per multipart file, subject to all lower configured quotas (the standalone default file quota is 32 GiB). Raising a file-byte quota alone does not bypass that chunk-count bound.

The store verifies every generated chunk hash and rechecks the declared whole-file hash during finalization. Invalid hashes/framing, quota failures, timeout and disconnect roll back the newly created upload, including chunks already committed. An active import hold protects its reservation across TTL expiry until `finishImport()` commits or rolls it back. Failed rollback is marked `IMPORT_ROLLBACK_FAILED`; the integrating controller rejects further multipart/import admission and shutdown readiness, retaining the hold, quota and owner lock for operator recovery. Expected transport cancellation whose rollback succeeds permits normal clean shutdown. Multipart uploads do not offer partial retries or resumable IDs before success.

Run `node test/multipart-render-upload.test.js`. It covers binary fidelity including boundary-like payloads, one-byte packet fragmentation, malformed/oversized metadata and headers, exact size/hash checks, extra parts, invalid framing, owner bindings, declared quota rejection, abort/transport cleanup and bounded read-ahead under a blocked store write. Route-level authentication/admission/shutdown tests belong to the integrating HTTP controller.

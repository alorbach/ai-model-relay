# Internal file-based NVENC encoder

**Historical record.** The prototype and its dedicated tests were removed in 1.1.0. The source and test instructions below describe commit `cf06ce7`. For the current service, see the [GPU job client guide](gpu-jobs-client.md).


`src/render-file-encode.js` exports `createRenderFileEncode`, a bounded file worker for a future trusted coordinator. It is **not connected to HTTP, uploads, persistent jobs, the JobManager, or the existing encode endpoint**. It does not add background execution, automatic scheduling, artifact downloads or cleanup timers.

## Coordinator contract

Configure the factory with an absolute operator-selected `workspaceRoot` and absolute FFmpeg `executable` (or `AI_MODEL_RELAY_FFMPEG_PATH`). Windows requires an `.exe`. Neither path may come from an untrusted request. The operator must protect the root and all its ancestors with private permissions/Windows ACLs; POSIX mode flags and symlink checks do not establish that boundary on Windows.

The coordinator creates a UUID-named directory under that root and writes a complete, immutable `source.mp4` (MP4/QuickTime) or `source.webm` there. Keep the workspace private and do not modify its source during execution. Sources must be regular, single-link files; symbolic links and hard-linked sources are rejected. Use a dedicated workspace tree, separate from the upload/job metadata roots. The worker does not accept source/output paths, URLs, archives, executable paths, filters or raw arguments in its payload.

```javascript
const { createRenderFileEncode } = require('./src/render-file-encode');

// Values provisioned by the local operator/coordinator, never request paths.
const encoder = createRenderFileEncode({
  workspaceRoot: operatorWorkspaceRoot,
  executable: operatorFfmpegPath,
  maxInputBytes: 32 * 1024 ** 3,
  maxOutputBytes: 2 * 1024 ** 3,
  timeoutMs: 15 * 60 * 1000,
});

const result = await encoder.run({
  workspace_id: coordinatorWorkspaceId,
  source_mime_type: 'video/mp4',
  preset: 'h264-nvenc',
  width: 1280,
  duration_seconds: 30,
}, { signal: coordinatorAbortSignal, setProgress: reportProgress });
```

Supported presets are `h264-nvenc` (default) and `hevc-nvenc`, with the same fixed FFmpeg arguments as the existing local encode adapter. No CPU fallback is provided. Duration is capped at 600 seconds. Width is an even integer from 64 to 3840; output fits within that width and 2160 pixels in height. Decoder frames are limited to 8,294,400 pixels, with bounded decoder/encoder/filter threads. Actual NVENC compatibility still depends on codec, frame dimensions, GPU and driver.

## Bounded storage and publication

Input defaults to at most 32 GiB; output defaults to at most 2 GiB. Both factory limits must be positive safe integers no greater than 32 GiB. These are per-job payload-byte limits, not aggregate disk reservations, free-space checks or filesystem quotas. A coordinator must enforce total admission/storage budgets separately.

FFmpeg emits fragmented MP4 through a process pipe. A backpressured, byte-counted stream writes it to disk without reading an entire input/output file into memory. Exceeding the output quota kills the worker and fails the job; a truncated file is not published as success.

The runner exclusively reserves `encode-output` within the workspace. An existing output directory causes failure rather than overwrite or implicit retry. After FFmpeg closes, the stream finishes and the temporary output is synchronized, it is published exclusively as `encode-output/encoded.mp4` through a same-filesystem hard link. The filesystem must support that operation; there is no unsafe overwrite fallback. Successful results return the workspace ID, relative output path, MIME type, byte size and preset, without absolute host paths or raw process logs.

The source remains owned by the coordinator. Pre-publication failures remove the runner's own temporary output/reservation where possible; they do not remove the source. A process crash can leave an output reservation or partial file. Published output has no automatic TTL. If publication occurs but later finalization fails, `file_encode_publication_uncertain` leaves the published file for coordinator recovery. Inspect/reconcile such workspaces rather than blindly rerunning them. Portable Node filesystem APIs do not guarantee power-loss durability on every filesystem.

## Cancellation and termination evidence

The encoder runtime deadline defaults to 15 minutes, with a configurable maximum of 30 minutes. Its timer starts after workspace checks, output creation and process spawning; it is not an end-to-end deadline covering every filesystem operation. Filesystem calls, synchronization and stream closure can stall independently and are not given abortable filesystem deadlines. A coordinator must account for those remaining I/O and resource-management risks.

Timeout, cancellation and output-stream failures stop the worker. Successful results require the FFmpeg `close` event and completed output storage; when termination is requested, the runner also observes process-tree termination evidence. On Windows the runner awaits `taskkill /T /F`; on POSIX it terminates the worker's dedicated process group. No command shell is used.

`termination_confirmed: false` is a fail-closed signal, not a normal completed cancellation. In particular, `file_encode_termination_unconfirmed` means worker/tree termination could not be confirmed. Windows taskkill failure also attempts direct child termination. If FFmpeg still does not emit `close` after the stop helper finishes, a bounded follow-up grace period stops waiting for that event and selects the explicit unconfirmed result. Filesystem cleanup/closure can still stall as described above, so this is not a universal end-to-end response deadline. The grace defaults to two seconds (configurable from 1 to 5,000 ms); the Windows stop helper itself has a five-second deadline. The coordinator must retain its GPU/resource reservation, prevent automatic retry/replacement work, and establish that all workers stopped before recovery. Returning this error does not establish that FFmpeg exited. The library cannot create an OS sandbox or establish that a failed termination has stopped every process.

Publication begins only after worker/stream completion; cancellation after the publication boundary does not retroactively remove a completed artifact. The coordinator must coordinate that boundary with its persistent job state and cancellation acknowledgements. Error responses use fixed messages instead of stderr, source paths, credentials or arbitrary exception text.

Run `node test/render-file-encode.test.js`, also included in `npm test` and `npm run test:release`. The initial real Windows NVENC smoke encoded a 640×480, 24 fps, one-second source; ffprobe and a full decode verified the resulting MP4, and the source remained unchanged. This small acceptance check does not establish multi-gigabyte performance or sandbox isolation.

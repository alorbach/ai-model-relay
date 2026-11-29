Blender sandbox resource controls
===============================

The server passes an immutable operator limits snapshot separately from scene
settings. CPU defaults are a two-CPU cap, two Blender/ffmpeg threads, Docker CPU
shares 128 and nice +10. The clean video verifier uses the same CPU settings,
but receives no GPU. CPU shares are relative scheduling weights under contention;
the CPU cap remains a separate upper bound. Nice is applied before Blender or
the verifier starts and inherited by ffmpeg/ffprobe subprocesses.

The default 100 ms GPU pause occurs only between completed frames. It cannot
interrupt an active frame, reserve GPU time for desktop applications, limit VRAM,
or guarantee responsiveness. Docker GPU access does not provide those controls.
Scenes remain explicitly operator-trusted Python only.

Input is streamed into bounded private tmpfs with no host mounts and no network.
Large blend input limits also increase the tmpfs and container memory limits;
these are RAM-backed, not a promise of available disk capacity. Python source is
capped separately at 256 MiB because its execution materializes the whole source.
Configured memory is an upper bound, not an availability reservation. Docker's
total memory does not prove that sufficient free memory exists for any job.

The output tmpfs remains 768 MiB and MP4 encoding remains capped at 512 MiB.
ZIP output streams to the host's bounded artifact store. A hard timeout removes
the whole container. For PNG-only ZIP jobs, complete verified PNG entries can be
repacked into a new ZIP64 artifact after confirmed daemon removal. Publication
requires the exact timeout outcome, no cancellation or other failure, at least
one complete frame, and a second strict streaming validation of the generated
ZIP. Until all checks finish, output stays in the store's private pending file.
The job remains failed with `code: blender_timeout`, `partial: true`, and actual
and expected frame counts; the artifact is named `partial-render.zip`.
MP4 and combined ZIP/video jobs never return partial artifacts. Their missing
finalization/frame sequence is not recoverable by this PNG-only path. Parser,
quota, storage, sandbox, cancellation and unconfirmed-removal failures publish
no partial artifact. PNG buffering is bounded by a 32 MiB encoded-frame cap plus
stream/zlib buffers and metadata; this is not a 32 MiB process-RAM guarantee.
There is no disk I/O throttle.

Worker Python changes require rebuilding the immutable sandbox image; runtime
CPU flags alone do not update an existing image's bootstrap scripts.

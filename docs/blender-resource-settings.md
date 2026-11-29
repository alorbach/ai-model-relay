# Blender resource settings

The local status page saves Blender profiles and individual limits through the
existing local-page-only `/v1/relay/settings` endpoint. A paired website can submit
render jobs, but cannot change these administrative settings. Settings persist in
the relay state. Each admitted job retains its resource snapshot; saving a new
profile affects subsequent jobs without restarting the relay. An idempotent retry
returns the original snapshot.

When explicitly set, `AI_MODEL_RELAY_BLENDER_STREAM_TIMEOUT_MS` is an operator
ceiling: a 30,000 ms environment limit restricts the balanced 30-minute profile
to 30 seconds. When unset, there is no implicit environment ceiling below the
supported 24 hours. `blender_effective` reports the effective timeout, whether a
ceiling was configured, its value, and its validity. Job manifests record the
effective timeout in their immutable limits snapshot. Invalid operator ceilings
fail closed; they do not silently restore a longer profile timeout.

`settings.blender` contains `profile` (`quiet`, `balanced`, `large`, or `custom`),
`limits`, and independent `storage` settings. Selecting a profile replaces its limits
and preserves storage settings. Individual numeric changes
merge with the current values and mark the profile custom. Values outside the
published `blender_bounds` are rejected, including unknown keys and numeric strings.
The public settings response includes profile definitions and technical limits.

The default Ausgewogen profile uses two CPU equivalents, two Blender threads,
CPU shares 128, nice 10 and a 100 ms pause between frames. Schonend uses one CPU
equivalent, one thread, shares 64, nice 15 and 500 ms pauses. CPU shares and nice
affect competition for CPU; the CPU quota caps container CPU time. GPU frame
pauses are best effort and do not guarantee GPU priority, utilization or VRAM
isolation. A single frame can still occupy the GPU continuously.

Balanced and quiet jobs accept up to 256 MiB scene input, reserve 3 GiB output,
use a 5 GiB container memory ceiling and allow 300 frames. Lange Laufzeit allows
24 hours, 3600 frames, 8 GiB scene input, 40 GiB output and a 16 GiB memory ceiling.
Input is staged in bounded RAM-backed tmpfs, so larger input consumes container
memory and requires adequate Docker/WSL memory. The container memory ceiling must
exceed the input limit by at least 4 GiB. These resource ceilings do not guarantee
that an arbitrary scene will fit. Rebuild the Blender sandbox image after changing
the supplied bootstrap scripts before relying on the extended limits.

The server applies a shared upload-plus-artifact payload budget, defaulting to
50 GiB. `settings.blender.storage.max_total_bytes` configures this global budget
from 1 to 4096 GiB in whole GiB steps. Uploads are charged once for their declared
size, including when several jobs pin them; workspaces additionally reserve their
control inputs and maximum output. Successful publication reduces the output
charge to actual bytes. Existing artifact-store ceilings of 50 GiB globally and
per owner still apply, as do upload-store defaults of 64 GiB globally and 32 GiB
per principal. Each job also checks its pinned upload, control record and reserved
output against a separate 50 GiB service budget. The public technical limits
identify the artifact ceilings with `artifact_store_max_total_bytes` and
`artifact_store_max_owner_bytes`; server capabilities report
`upload_and_artifact_quotas_shared: true`. Reducing the shared budget preserves
retained data and blocks new allocations until usage falls.

`settings.blender.storage.retention_ms` defaults to 24 hours and accepts whole
hours from 1 hour to 30 days. Uploads snapshot retention at creation; each new
Blender job snapshots its retention at admission, and its published artifact's
lifetime starts at publication. An explicit upload-service `ttlMs`/`TTL_MS`
continues to override this setting for uploads. Changes do not rewrite existing
expiry times. Cleanup runs every minute and sweeps both stores before each new
upload or artifact-workspace reservation; active
leases, workers and readers prevent deletion and remain charged. The public
`blender_storage_bounds` describe both storage fields. See
[shared storage settings and recovery](render-storage-budget.md).

Output reservation checks available
disk space before rendering; other programs can consume that space afterwards.
The 50 GiB budget is a service quota, not a filesystem partition or reserved disk
space. Individual output files and MP4 verification retain separate technical
limits; MP4 is limited to 512 MiB. Dimensions remain at most 3840 per axis and
8,294,400 pixels. No 50 GiB RAM allocation is implied.

Timeout or cancellation stops the container using the existing termination checks.
Timed-out PNG-ZIP jobs can expose a validated partial artifact after confirmed
container removal; cancellation and other failures do not. See the partial-output
conditions in [Blender sandbox execution](render-blender-sandbox.md).

## Measured 2 GiB input path

On 2026-11-29, an isolated temporary HTTP server accepted an exact
2,147,483,648-byte `.blend` through 128 chunks of 16 MiB. The input was an own,
valid 39,468,235-byte scene followed by zero padding; a smaller padded input first
confirmed Blender's tolerance. This tests file-size handling and streaming, not
the complexity of a representative 2 GiB Blender project.

The large-based custom snapshot used one CPU, one thread, shares 64, nice +15,
a 500 ms inter-frame pause and a 300-second deadline. Docker inspection confirmed
the 16 GiB memory/swap ceiling, 8.5 GiB input tmpfs, 8 GiB file-size ceiling,
read-only filesystem and disabled network. The configured 8 GiB input limit
requires at least 12 GiB memory under the input-plus-4-GiB validation rule; this
run used 16 GiB and did not separately test a 12 GiB ceiling.

Upload plus completion/hash checks took 13.556 seconds (151.1 MiB/s). The subsequent
container transfer, one 64x64 CUDA frame, download and strict PNG/ZIP validation
took 156.691 seconds (13.1 MiB/s across that combined stage). Total elapsed time,
including the tolerance probe, padding, hashing and cleanup, was 177.454 seconds.
The test process's sampled peak RSS was 246,906,880 bytes (235.5 MiB); it streamed
the file without a 2 GiB host buffer. Container memory samples reached 2.058 GiB
against the inspected 16 GiB ceiling. The valid output ZIP was 6,319 bytes.

Input SHA256: `3809a748d811d6c13f7d0aa147147e504d05e6166f305de4a99c1438fd2cfdf0`.
The container's termination was confirmed and its absence independently checked;
the temporary server closed, and the padded file and both test storage directories
were removed. An earlier 60-second test timed out safely during container input
transfer; the successful repeat used asynchronous monitoring and adequate time.
Neither 8 GiB input nor 40 GiB output was generated or verified by this test.

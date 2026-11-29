# Blender project ZIP input

The existing owner-bound upload API also accepts a finalized ZIP containing a
Blender project and its relative assets. Submit it to the normal Blender job API:

```json
{"request_id":"project-001","payload":{"upload_id":"00000000-0000-4000-8000-000000000001","input_type":"project_zip","project_file":"scene/main.blend","backend":"cuda","frame_start":1,"frame_end":60,"width":1080,"height":1920,"fps":30,"samples":8,"output_format":"png_zip"}}
```

`project_file` is the exact, case-sensitive archive-relative `.blend` path. It is
required only for `project_zip`. Use forward slashes and Blender-relative asset
paths, for example `//../assets/texture.png` in `scene/main.blend`. Multiple blend
files are allowed; the caller must select one explicitly. No entry is selected
by guessing. Assets stay in the disposable container and are never extracted on
the host. Rebuild the Docker image and pin its new immutable ID before use.

The input budget covers **compressed ZIP plus expanded file bytes together**.
For example a 70 MiB archive with 200 MiB expanded payload exceeds the balanced
256 MiB input limit. This preserves the existing `/tmp` and container RAM budget;
expansion does not create an additional unaccounted workspace. The container's
runtime deadline includes transfer, validation, extraction and rendering.

Accepted ZIPs use stored/deflated entries, at most 4096 files/directories, a central
directory of at most 4 MiB, paths of at most 1024 UTF-8 bytes and 32 components,
and at most 100-fold compression per file (with a 1 MiB small-file allowance).
ZIP64 input, comments, extra fields, encryption, unsupported flags/compression,
duplicate or case-colliding names, file/directory conflicts, traversal, absolute
paths, drive/UNC paths, backslashes, noncanonical Unicode, control characters,
symlinks and all special file types are rejected. Some ZIP tools add timestamp
extra fields: export a plain ZIP without extra metadata. The generated output
ZIP64 format is independent of these input restrictions.

Local headers must match the central directory's names, flags, compression,
versions, timestamps, CRCs and sizes (streaming records may declare zero local
CRC/sizes and must carry matching data descriptors). Local-only extra fields,
invalid offsets, overlapping records, gaps and unaccounted prefixes are rejected
before extraction creates any project files.

Extraction creates only new regular files under a fresh private project root,
streams decompression in bounded chunks, checks cumulative actual bytes and CRCs,
and never uses `extractall`. Blender opens the selected file with autoexecution
disabled and `use_scripts=False`. ZIP Python files are never executed. Every
unpacked external reference reported by Blender must resolve to an existing path
inside the extracted project or the pinned Blender image's read-only bundled
asset tree (`/opt/blender/4.5/datafiles/assets`, including factory brushes).
Missing files, other external absolute dependencies and
unresolved UDIM/sequence patterns fail; pack those resources before uploading.
This path does not guarantee every third-party add-on's custom references are
discoverable. Add-ons are not installed from the project. The existing local
operator opt-in and shared-GPU resource caveat still apply.

CUDA remains the only accepted backend. OptiX requires suitable GPU/driver/image
support and a separately validated device path; Eevee requires a validated
headless graphics context and graphics-driver path. Neither is enabled or
advertised as operational by this change. No CPU/backend fallback is introduced.

Run `node test/blender-project-archive.test.js` for request validation and Python
archive adversarial tests. These tests do not prove a GPU render or verify a
running Docker image; a real project/texture render is separate deployment
evidence. `scripts/blender-project-smoke.js` generates its own nested `.blend` and
external PNG texture in a locked-down container, runs the production Docker
runner, validates the returned PNG ZIP, and requires confirmed container removal.
It requires explicit `RELAY_SMOKE_DOCKER` and immutable `RELAY_SMOKE_IMAGE`.

On 2026-11-29 this smoke passed with separate local test image
`sha256:ac1e018f1531f7b6f0c0c78940377b0891fac21c465edf498ebe0fea0e0df93e`:
one 64x64 CUDA frame, 101954 input ZIP bytes, 6339 validated output ZIP bytes and
confirmed termination. The test image extends the existing locally verified
Blender 4.5.9 image with the new bootstrap and archive module. This is direct
runner evidence; no running Relay configuration was changed and it is not an
end-to-end HTTP/pairing smoke.

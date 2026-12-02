# Offline Whisper-small legacy-worker image

Whisper Medium and Large v3 share this provisioner's offline build pipeline.
See [the variant instructions](variants/README.md) for their locks, receipts and
exact commands. The default Small build uses the separate local tag
`relay-asr-legacy:whisper-small-optimized-locked-20261130` and records its own
[image receipt](image.receipt.json) and [CPU receipt](cpu-verification.receipt.json).
The verified local image is
`sha256:22e67454071d06a2e8b6002a66065f281fbc74157b05d875e4e9d2d30271d58c`
and occupies 4,457,985,565 bytes. Docker history reports one 486 MB model copy
layer and a 91.6 kB permissions and worker metadata layer. The image is
486,214,370 bytes smaller than the retained historical build.

This provisions the existing `whisper-small` model, not the earlier tiny fixture.
It does not enable the relay sandbox or grant GPU/cancellation/timestamp evidence.

The immutable Linux/amd64 base is
`sha256:9050d09204aaab04163b536993e3c185049bd7237c62add51959d1c5e4095904`
(3,516,864,959 bytes, shared with the earlier experiment). Offline staged
downloads occupy 617,347,718 bytes.
Docker build cache adds implementation-dependent overhead. Nothing is pushed.

## Inputs and provenance

- `model.lock.json`: official `Systran/faster-whisper-small`, exact revision
  `536b0662742c02347bc0e980a01041f333bce120`. Five files total 486,214,370 bytes.
  `model.bin` is 483,546,902 bytes with SHA256
  `3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671`.
  Small-file bytes were checked against the revision's Git blob IDs before
  recording their SHA256. The weight SHA256/size came from that revision's LFS
  metadata. The model card declares MIT and is included in the image.
- `debian.lock.json`: 193 exact Debian bookworm amd64/all package versions,
  131,133,348 bytes, from official Debian repositories. SHA256 values came from
  apt metadata accepted by Debian's signature-verifying apt resolver. Downloads
  use HTTPS and are checked against those SHA256 values and exact sizes.
  This adds Debian ffmpeg `7:5.1.9-0+deb12u1` and its resolved dependencies.
  The installed `/usr/share/doc/*/copyright` notices remain in the image.
  `intended_base_image` is a target declaration; the standalone resolver cannot
  attest where it ran and explicitly emits `resolver_environment_unverified`.
  It does not prove that metadata came from the target image. The build receipt
  separately proves the actual build base ID and inherited layers. These are
  distinct claims. The corrected provenance labels change no package URL,
  version, size or SHA256; `download.receipt.json` retains the original lock hash
  and records the metadata-only correction without invalidating asset checks.
- `runtime-requirements.lock`: the prior image's complete 26-package Linux
  wheel/version/hash lock, including faster-whisper 1.2.1, CTranslate2 4.6.0,
  numpy 2.2.6, NVIDIA cuBLAS 12.4.5.8 and cuDNN 9.1.0.70. The exact base image
  contains those dependencies; every listed installed version is checked during
  the offline build. Earlier acquisition/provenance is documented in
  `asr-provision-report.md`, `asr-provision-image-wheels.json`, and the original
  pinned Python/Debian image recipe. NVIDIA libraries carry their own license
  terms; Debian ffmpeg and its dependencies carry their individual notices.
- `worker.lock.json`: SHA256 of the exact repository worker sources copied into
  the image. No host model cache or temporary test fixture supplies weights.

These are recorded license declarations and retained notices, not a blanket
redistribution authorization or a source/binary security audit. No gated model,
account token, private dataset or customer audio was used. Public upstream URLs
are retained in the manifests; temporary signed CDN redirect URLs are not logged.

## Reproduction

Run from the repository root. The first step is an explicit bounded online
preparation step. It uses only the already-frozen lock files, verifies every
asset, reuses matching staged assets and refuses mismatching existing files.
Staged public model/package bytes are ignored by Git.
The preparer rejects symlink/junction/reparse ancestors and escaping destinations
before creating directories or writing files, including partials, code copies
and receipts. It rechecks destination paths before publishing downloaded files.

```powershell
node sandbox/asr/provision-whisper-small/prepare.js
node sandbox/asr/provision-whisper-small/build.js
node sandbox/asr/provision-whisper-small/verify-cpu.js
```

The build/verification require access to the local Docker Linux engine.
`ASR_PROVISION_DOCKER` may name the absolute Docker executable on another host.
The exact base image must already exist locally under
`relay-asr-provision:tiny-locked-20261129`. `build.js` checks its immutable image
ID before the build, verifies the complete inherited layer prefix afterward,
and rechecks the tag. BuildKit cannot use a local configuration image ID as a
Dockerfile `FROM` reference, so the wrapper's identity checks are mandatory.
Do not invoke this Dockerfile directly with an unverified replacement base tag.
The reviewed builder captures embedded-input hashes from the private build
context and captures host tooling hashes before invoking Docker, so later source
tree edits cannot rewrite build provenance.
This snapshot includes `.dockerignore` because Docker evaluates it to select
context contents. New receipts include `model-variant.js` and `asset-paths.js`
for every build, since the builder loads both for the default build as well as
variants. The checked-in optimized Small image receipt predates that coverage.
Its recorded builder and snapshot helper are preserved in
[`build.at-optimized-image-build.source.txt`](build.at-optimized-image-build.source.txt)
and [`build-source-snapshot.at-optimized-image-build.source.txt`](build-source-snapshot.at-optimized-image-build.source.txt).
The variant receipts also match that archived snapshot helper.

`build.js` first rejects extra files/directories and symlink/reparse inputs in
every asset folder, checks every locked byte/hash, and copies only whitelisted
inputs into a fresh private temporary build context. It then checks those copied
bytes again. Docker receives that context, never the mutable asset tree or the
full repository. The temporary context is removed after the build.

Docker runs with `--network none --pull=false`. The in-build verifier independently
requires the exact locked inventory, rejects symlinks and verifies every hash
before `dpkg` or model/code copying. Unlisted .deb, model or Python files cannot
be admitted by wildcard installation/copying. Debian
archives are supplied through a read-only BuildKit bind and installed offline;
there is no apt index, package/model download, or GPU operation during the build.
The selected model replaces the inherited Tiny directory contents. The build
copies verified model files once with root ownership and mode `0444`. A later
layer only sets the model directory to root-owned mode `0555` and updates worker
metadata. The runtime uses UID/GID 10001 and a read-only root filesystem.
The integrity helper uses bounded 64 KiB SHA256 reads and a context-managed file
handle, including on read errors. It works with the repository's Python 3.8+
test contract; the chunking, late-byte corruption and handle-closure regressions
were also executed successfully under the installed Python 3.10 interpreter.

The frozen locks make artifact bytes and versions reproducible. They do not
promise a bit-identical Docker image ID: dpkg/build metadata and timestamps can
differ. This path depends on the retained exact base image; it does not claim to
rebuild that base from source. Losing the base requires separately reconstructing
its previously recorded locked recipe and reviewing the resulting new identity.
Versioned upstream Debian URLs may eventually disappear; retained offline assets
allow continued builds, and a missing/mismatching download fails closed.

`resolve-debian.py` records the one-time official apt resolution used to create
the Debian lock. It is not part of ordinary preparation or build. Rerunning it
against future repository metadata would require reviewing a changed lock.

## CPU-only verification and remaining gates

`image.receipt.json` records image/base identities, verified base layer prefix,
size and source hashes. `build.log` records the successful offline build.
`cpu-verification.receipt.json` records an actual run of that exact image with:

- `--runtime runc`, no GPU request, `NVIDIA_VISIBLE_DEVICES=void`, empty
  `CUDA_VISIBLE_DEVICES`, and an assertion that `/dev/nvidia*` is absent;
- network disabled, read-only root, UID 10001, no capabilities, two CPUs,
  3 GiB RAM/swap, 64 PIDs, no persistent logs, and 64 MiB tmpfs;
- exact verification of the embedded model inventory, file sizes and SHA256 values,
  with a SHA256 of the model lock returned by the container, and checks of root
  ownership, file mode `0444` and directory mode `0555`;
- actual offline `WhisperModel(..., device='cpu', compute_type='int8')` load,
  reporting `cpu`/`int8_float32` and a measured 4.369-second load;
- exact bounded stdin-framing roundtrip with Unicode reference text;
- the actual legacy-worker decoder converting synthetic 44.1 kHz stereo WAV
  and MP3 into one-second mono 16 kHz PCM WAV.

No speech inference was performed, and this is not validation of the legacy
worker's CUDA path, float16 execution, transcription quality, word timestamps,
long-audio limits, cancellation, crash recovery or production capacity. No GPU was
accessed. The harness creates a uniquely named container, checks successful exit,
forcibly removes it, separately confirms daemon absence, and requires every CLI
to emit close. Timeout waits for bounded CLI termination and still performs
removal/absence checks. Unconfirmed cleanup or CLI close fails closed and writes
no success receipt for that attempt. A CLI that does not close after the bounded
kill grace is unreferenced so it cannot hold the verifier's Node event loop open;
its termination remains unconfirmed. A real-process liveness regression covers
this case. The final receipt records confirmed
termination, container removal and CLI close. No relay service or setting
was changed or restarted. Do not set the adapter's CUDA/timestamp/cancellation
assertions from these CPU checks. Any future real GPU acceptance must use the
shared production JobManager queue and the exact final reviewed image.

Regression checks without GPU or downloads:

```powershell
node test/asr-provision-cpu-cleanup.test.js
node test/asr-provision-cpu-liveness.test.js
node test/asr-provision-inventory.test.js
node test/asr-provision-asset-paths.test.js
node test/asr-provision-source-snapshot.test.js
python -B sandbox/asr/provision-whisper-small/test_inventory.py
python -B sandbox/asr/provision-whisper-small/test_resolver_provenance.py
```

The Windows host inventory test needs permission to create its own temporary
junction; it was run with that permission. Fault tests cover injected extra
.deb/model/code files, symlink/reparse input, create/output failure, timeout,
missing CLI-close evidence and failed/unconfirmed container removal.

All seven integrity regressions and the complete repository sandbox-Python test
runner passed under Python 3.10, without the previous ResourceWarnings.

## Historical image and receipts

The original `relay-asr-legacy:whisper-small-locked-20261130` tag retains image
`sha256:58bdcae742d443b0d1af1ef23a0897db5b60714635ed60a69e38cde53563dd9b`
(4,944,199,935 bytes). The [historical build receipt](historical/58bdcae7/image.receipt.json)
captures that image and its original build sources. The [historical CPU receipt](historical/58bdcae7/cpu-verification.receipt.json)
captures the same image's root-owned `0555` model files and its 3.544-second CPU
load. The exact builder, resolver and verifier snapshots for past receipts are
archived as `.source.txt` files. The resolver's historical target declaration
does not attest where it ran. Any operator assertion for that earlier digest
stays tied to that digest.

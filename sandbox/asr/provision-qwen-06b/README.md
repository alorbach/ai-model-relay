# Offline Qwen3-ASR and ForcedAligner images

This provisions the existing legacy ASR sandbox adapter with two fixed provider profiles. The ASR profile uses Qwen3-ASR-0.6B with the paired ForcedAligner for timestamps and accepts transcription requests without a language. ForcedAligner requests require reference text and an explicit `language` or `locale`. If the language is missing or blank, the sandbox adapter returns `qwen_aligner_language_missing` before starting a worker. Both images use the same locked model and runtime layers.

## Pinned inputs

| Input | Revision | Weight bytes | Weight SHA-256 |
| --- | --- | ---: | --- |
| [Qwen/Qwen3-ASR-0.6B](https://huggingface.co/Qwen/Qwen3-ASR-0.6B/tree/5eb144179a02acc5e5ba31e748d22b0cf3e303b0) | `5eb144179a02acc5e5ba31e748d22b0cf3e303b0` | 1,876,091,704 | `79d6cbd4c98c7bbffe9db2edac07f56cd6637d0d5944b27f6c2b8353840323ea` |
| [Qwen/Qwen3-ForcedAligner-0.6B](https://huggingface.co/Qwen/Qwen3-ForcedAligner-0.6B/tree/c7cbfc2048c462b0d63a45797104fc9db3ad62b7) | `c7cbfc2048c462b0d63a45797104fc9db3ad62b7` | 1,835,544,544 | `47831d0e82f96b20e9034dba01a075ee06436654719f6a68289e49f1b65ce0e7` |
| [Qwen/Qwen3-ASR-1.7B, shard 1](https://huggingface.co/Qwen/Qwen3-ASR-1.7B/tree/7278e1e70fe206f11671096ffdd38061171dd6e5) | `7278e1e70fe206f11671096ffdd38061171dd6e5` | 4,220,320,824 | `a4cd1f1a04d90b757dc7f7dd26254e69a013b19e80efe590a83c6a3bde8608d6` |
| [Qwen/Qwen3-ASR-1.7B, shard 2](https://huggingface.co/Qwen/Qwen3-ASR-1.7B/tree/7278e1e70fe206f11671096ffdd38061171dd6e5) | `7278e1e70fe206f11671096ffdd38061171dd6e5` | 478,200,688 | `6e0b9d9e09e2e0238e7ef3cc8a484ab387e91b90f1900bedf88bc92d7929ccfc` |

All three revisions declare Apache-2.0. `model.lock.json` and `model-17b.lock.json` record the publisher’s pinned LFS digests and the hashes of the configuration, tokenizer and model-card files. The 1.7B lock includes the Safetensors index and its verified mapping to the two locked shards. Small model files were checked against their Git blob SHA-1 before recording SHA-256. The images include their model cards and the standalone Apache-2.0 license text obtained from the ASF. The Qwen ASR wheel retains its license file under its installed `.dist-info` directory. Debian retains the individual package notices in `/usr/share/doc`.

`wheel.lock.json` records 86 exact public PyPI binary wheels, including Qwen ASR 0.0.6, Transformers 4.57.6 and Accelerate 1.12.0. Hashes came from a pip binary-only dry-run report for CPython 3.11 on Linux x86_64 and sizes from PyPI’s files endpoint. The one-time resolver report was generated against the intended local runtime. Its environment metadata does not independently attest that base. The build receipt separately records the actual base ID and verifies inherited layers. The exact Debian Bookworm base contains Python 3.11, Torch 2.5.1 with CUDA 12.4 and NumPy 1.26.4. FFmpeg `7:5.1.9-0+deb12u1` is installed from the existing shared [Debian package lock](../provision-whisper-small/debian.lock.json). `worker.lock.json` records the hashes of the legacy adapter and repository’s Qwen runner, with LF line endings.

`download.receipt.json` records 105 staged 0.6B model, license and wheel files totaling 3,976,157,869 bytes. `download-17b.receipt.json` records the additional 11 files totaling 4,703,112,789 bytes. The build reused 131,133,348 bytes of already-staged Debian archives. The receipts measure successfully staged bytes. Earlier dependency resolution and interrupted requests used additional network traffic.

## Reproduce locally

Run from the repository root with Node.js 20.3 or later and the exact base available to the local Docker Linux engine under `relay-upscale-image-base:cbb9b88f23033f05a8160db466a79841983095bad98468ba4dbab9eabb06a330`. The immutable image ID is `sha256:cbb9b88f23033f05a8160db466a79841983095bad98468ba4dbab9eabb06a330`. The shared Debian archives must already be staged in `sandbox/asr/provision-whisper-small/assets/debs`. The [Whisper preparation procedure](../provision-whisper-small/README.md) documents how to stage those archives on a fresh checkout.

```powershell
node sandbox/asr/provision-qwen-06b/prepare.js
node sandbox/asr/provision-qwen-06b/build.js
node sandbox/asr/provision-qwen-06b/verify-cpu.js
```

`prepare.js` bounds staged model and wheel bytes to 4 GiB for 0.6B and 5 GiB for the additional 1.7B variant, streams each approved public download through its locked size and hash checks, and checks any existing staged files before reusing them. Downloaded bytes and the raw resolver report are Git-ignored. `resolve-locks.js` records the one-time acquisition method. A change to any lock requires separate review.

`build.js` checks the local tag’s immutable ID before each build and validates the inherited layer prefix afterward. It copies only declared files into a fresh temporary context, rejects unexpected inventories and symlink/reparse paths, verifies staged copies, and removes the temporary context. It bounds the combined model, wheel, Debian and worker assets to 4 GiB. Build steps run with networking disabled and install only hash-pinned wheels and verified Debian archives. The in-build verifier independently hashes each file and checks the exact inventory before `dpkg` or `pip` run. The resulting 0.6B tags share every filesystem layer except the fixed provider manifest. Set `ASR_PROVISION_DOCKER` to an absolute Docker CLI path when the default path differs.

To add 1.7B after the 0.6B image build, run:

```powershell
node sandbox/asr/provision-qwen-06b/prepare.js model-17b
node sandbox/asr/provision-qwen-06b/build-17b.js
node sandbox/asr/provision-qwen-06b/verify-cpu.js model-17b
```

The 1.7B builder caps context assets at 5 GiB and verifies the exact 0.6B aligner image ID from `image.receipt.json`. The resulting image inherits that image’s Aligner, dependency and worker layers and replaces the visible ASR model files with the 1.7B snapshot. The original 0.6B model bytes remain part of the shared base layer and account for part of the larger image’s reported size.

## Verification scope

The offline CPU verifier checks the current lock bytes against the build receipt and uses the receipt’s immutable image ID. It runs with `runc`, networking disabled, no NVIDIA devices, read-only root, UID 10001, no Linux capabilities, and bounded process, memory and temporary storage limits. It checks both model inventories, license and worker hashes, the legacy framing, and FFmpeg decoding a synthetic WAV. It loads the ASR plus ForcedAligner pair for each ASR profile and the aligner alone for the alignment profile on CPU using bfloat16. Every verifier container must exit and be confirmed removed. CUDA, speech inference, timestamp correctness, cancellation and real queue behavior require separate acceptance.

On 2026-11-30, the 0.6B ASR and ForcedAligner images each built offline and passed the CPU verifier. The [image receipt](image.receipt.json) identifies the local tags, two immutable image IDs and their identical runtime layers. The [CPU receipt](cpu-verification.receipt.json) records the verified root-owned model modes of `0555`, UID 10001, successful model loads and confirmed container cleanup. Docker history showed that model copying and permissions share the 5.16 GB model-and-dependency layer. The standalone ASR and aligner profile layers each add only the provider manifest.

The 1.7B image also built offline and passed the CPU verifier with both the 1.7B ASR model and the reused ForcedAligner loaded together. It adds 4,703,128,387 bytes to the shared Aligner image. Docker history showed one layer containing the new 1.7B model files and their permissions. The [1.7B image receipt](image-17b.receipt.json) records the exact base-image ancestry, and the [1.7B CPU receipt](cpu-verification-17b.receipt.json) records the model and cleanup checks.

The [historical host-tool source snapshot](host-sources-at-06b-image-build.json) reconstructs and matches each SHA-256 in the 0.6B build receipt after subsequent edits added the context cap and 1.7B workflow. The embedded 0.6B recipe, verifier and input locks stay bound to the image receipt. Current CLI commands use the reviewed source files alongside those locks.

```powershell
python -B sandbox/asr/provision-qwen-06b/test_inventory.py
node test/asr-provision-qwen-budget.test.js
node test/asr-provision-qwen-cpu-lock.test.js
```

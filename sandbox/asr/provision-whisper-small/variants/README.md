# Offline Whisper Medium and Large v3 images

These local Linux/amd64 images package the existing relay model choices for the legacy ASR worker. Each reuses the exact local base `sha256:9050d09204aaab04163b536993e3c185049bd7237c62add51959d1c5e4095904`, the pinned Debian packages and the worker sources from the [Whisper Small provisioner](../README.md). The build removes the inherited Tiny files from the runtime model directory before copying the selected model. Docker still shares the inherited image layers.

| Relay model | Converted model repository | Revision | Declared license | Weight bytes |
| --- | --- | --- | --- | ---: |
| `whisper-medium` | [Systran/faster-whisper-medium](https://huggingface.co/Systran/faster-whisper-medium/tree/08e178d48790749d25932bbc082711ddcfdfbc4f) | `08e178d48790749d25932bbc082711ddcfdfbc4f` | MIT | 1,527,906,378 |
| `whisper-large-v3` | [ctranslate2-4you/whisper-large-v3-ct2-float16](https://huggingface.co/ctranslate2-4you/whisper-large-v3-ct2-float16/tree/412f4590f574d744e61ea4c54579f217f0c60a10) | `412f4590f574d744e61ea4c54579f217f0c60a10` | Apache-2.0 | 3,087,284,276 |

Large v3 uses the relay's float16 CTranslate2 repository. Its model card identifies the [OpenAI Whisper Large v3 checkpoint](https://huggingface.co/openai/whisper-large-v3/tree/06f233fe06e710322aca913c1bc4249a0d71fce1), whose Hub metadata also declares Apache-2.0. The pinned OpenAI revision documents upstream provenance. The conversion card does not identify the exact source checkpoint revision used for the conversion.

The variant locks specify exact file names, HTTPS origins, byte counts and SHA-256 hashes. The weight sizes and hashes were independently checked against the revision's LFS metadata. Non-weight bytes were checked against the corresponding Git blob IDs. Both unmodified model cards are included alongside their model files. The total staged model size is 1,530,573,740 bytes for Medium and 3,091,008,830 bytes for Large v3. The installation uses model data and the repo's own worker. It does not execute upstream sample code.

## Reproduce

Use the previously verified local base tag `relay-asr-provision:tiny-locked-20261129`. Prepare the common Debian and worker inputs once if they are absent. The prepare commands are the online steps. The build and verification use the local Docker Linux engine.

```powershell
node sandbox/asr/provision-whisper-small/prepare.js --shared
node sandbox/asr/provision-whisper-small/prepare.js whisper-medium
node sandbox/asr/provision-whisper-small/prepare.js whisper-large-v3
node sandbox/asr/provision-whisper-small/build.js whisper-medium
node sandbox/asr/provision-whisper-small/build.js whisper-large-v3
node sandbox/asr/provision-whisper-small/verify-cpu.js whisper-medium
node sandbox/asr/provision-whisper-small/verify-cpu.js whisper-large-v3
```

Each build validates the selected model plus the shared Debian and worker inputs. It copies the allowlisted files into a private context, independently rechecks the context and builds with `--network none --pull=false`. The image receipt binds the model lock and build-source hashes to the image identity and verified base-layer prefix. CPU verification runs the image by ID with Runc, no GPU devices, no network, a read-only root, two CPUs and at most 5 GiB for Medium or 8 GiB for Large v3. It checks the exact installed model inventory and SHA-256 hashes, loads the model locally with CTranslate2 CPU INT8, and exercises the worker's framing and WAV/MP3 decoder. The receipt requires confirmed exit and container cleanup.

The verified model files enter one layer as root-owned mode `0444`. The next layer sets the directory to `0555` without rewriting the weight files. The CPU check enforces ownership and both modes at runtime as UID/GID `10001`.

The variant directories record the download, build and CPU receipts. Model assets and local build logs remain ignored by Git. These checks cover model load and media preparation. CUDA execution, speech inference, timestamps, cancellation and relay activation require separate acceptance.

The checked-in variant image receipts hash the [builder captured before those builds](../build.at-variant-image-build.source.txt). The current builder uses a separate output tag for the default Whisper Small build. Variant tags and image digests are unchanged. The CPU receipts use the current shared verifier.

## Verified local images

Both variants passed CPU verification in `int8_float32` mode on 2026-11-30. Load times exclude the preceding file verification and media checks.

| Model | Local Docker tag | Size in bytes | CPU load | Evidence |
| --- | --- | ---: | ---: | --- |
| Medium | `relay-asr-legacy:whisper-medium-locked-20261130` | 5,502,344,951 | 7.187 s | [Image](whisper-medium/image.receipt.json), [CPU](whisper-medium/cpu-verification.receipt.json) |
| Large v3 | `relay-asr-legacy:whisper-large-v3-locked-20261130` | 7,062,781,321 | 24.147 s | [Image](whisper-large-v3/image.receipt.json), [CPU](whisper-large-v3/cpu-verification.receipt.json) |

`docker image history` confirmed one model copy layer per image. The later permissions and worker metadata layer occupies 91.6 kB for Medium and 92.3 kB for Large v3. The earlier builds put a duplicate copy of every model file in this layer. The resulting image size fell by 1,530,573,740 bytes for Medium and 3,091,008,830 bytes for Large v3.

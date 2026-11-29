# Isolated CUDA ASR provisioning evidence — WIN11AL, 2026-11-29

This is a separate operator experiment, not activation of a relay backend. No
existing relay settings, running relay process, host ASR implementation, GPU
driver or OS installation was changed. No OS restart was needed. Existing Docker
Desktop and the GPU driver were used; dependencies were installed only in new
Docker image layers. No host fallback was invoked.

## Host and immutable inputs

- Docker Desktop 4.95.0, Linux Engine 29.8.2, WSL2 kernel
  `6.6.87.2-microsoft-standard-WSL2`, linux/amd64.
- Final locked test image local ID:
  `sha256:9050d09204aaab04163b536993e3c185049bd7237c62add51959d1c5e4095904`,
  tag `relay-asr-provision:tiny-locked-20261129`, size 3,516,864,959 bytes.
  Initial bootstrap image remains tagged `relay-asr-provision:tiny-20261129`,
  ID `sha256:b3285c328517f3faf80fdd8db87cafe495535a0479dd9b72cf403217f2682b29`.
- NVIDIA GeForce RTX 3060, 12,288 MiB, host driver 617.14.
- Official Docker Python 3.11.14 slim-bookworm linux/amd64 base:
  `python:3.11.14-slim-bookworm@sha256:83f339c1be6340ae1096010fdccf6552ac932d8f410d45d206014916bdf37e48`.
- Package versions, platform-specific wheel SHA256 hashes, official PyPI metadata
  URLs and license declarations are in `asr-provision-requirements.lock` and
  `asr-provision-wheels.json`. All 26 packages are pinned, including dependencies.
  Principal packages: faster-whisper 1.2.1, CTranslate2 4.6.0, numpy 2.2.6,
  NVIDIA cuBLAS 12.4.5.8 and cuDNN 9.1.0.70.
- Model: `Systran/faster-whisper-tiny`, revision
  `d90ca5fe260221311c53c58e660288d3deb8d356`, model-card license MIT.
  `model.bin` is 75,538,270 bytes with SHA256
  `dcb76c6586fc06cbdac6dd21f14cfd129cc4cdd9dce19bf4ffa62e59cbe6e6d1`.
  Every small file was checked against the snapshot's Git blob hash; the weight
  was checked against its upstream LFS SHA256. SHA256 hashes and fixed source
  URLs for all five files are in `asr-provision-model.json`.
- Image worker equals `sandbox/asr/asr.py`, SHA256
  `ed65be860b241c864c1792a38af1db086cb2f4e49dc8e7bcf6520eca6f8cdf81`.
  Tested JS adapter SHA256:
  `77cdcb2c2be38fce4e892313536555ebd8c5671bf817a60233f83ab468826d93`.

The primary sources were the [official Python image](https://hub.docker.com/_/python),
[faster-whisper documentation](https://github.com/SYSTRAN/faster-whisper#requirements),
official PyPI JSON release metadata and the
[Systran model repository](https://huggingface.co/Systran/faster-whisper-tiny).
The wheel metadata declares MIT for faster-whisper/CTranslate2, BSD licensing
for numpy/PyAV, Apache licensing for several model utilities, and NVIDIA
proprietary licenses for cuBLAS/cuDNN. The detailed declarations are retained,
including mixed licenses. This records provenance and integrity, not an
independent source/binary security audit or a redistribution-license review.
The official Debian/Python base is pinned but not claimed vulnerability-free.

## Real execution evidence

`asr-provision-smoke.js` imports only the worker adapter, not the relay server.
It invokes real Docker through the adapter, using its existing restricted
container arguments: no network, no host mounts, read-only root, UID 10001,
all capabilities dropped, no-new-privileges, device 0, 2 CPUs, 6 GiB RAM/swap,
64 PIDs, 64 MiB tmpfs, 20 MiB input and 8 MiB output limits, offline model paths.
The worker requests CUDA float16 and raises on missing CUDA; it has no CPU
fallback. A separate real CTranslate2 probe saw one CUDA device and float16
support. Probe and test evidence are recorded separately from configuration.

The final English fixture was synthesized locally with the already installed
Microsoft Zira Desktop en-US voice. Reference:
`This is a short test. Speech is recognized safely inside a sandbox.`
It is a mono 16 kHz, signed 16-bit PCM WAV, SHA256
`2acca48a4b113df384b94ec7916e3f290ac2631b7eb0fc5dee538ba53f3ef07f`.
No private/customer audio was used.

`asr-provision-smoke-result.json` retains actual transcript, word timestamps,
segment timestamps, SRT, elapsed times, reference comparison, cancellation
state, and CLI process exits for the final immutable image. The cancellation
input repeats this same harmless sample up to 480 seconds. After 2 seconds of
attach, the harness inspects the exact container and requires Running=true
before requesting AbortController cancellation. Success requires
`asr_cancelled`, confirmed termination, actual Docker CLI process exits, and a
separate daemon inventory showing that exact container absent. This confirms
removal of a running job; it does not establish the precise CUDA kernel running
at the instant of cancellation.

Review rerun at 2026-11-29 22:23 UTC: 5.815 seconds of audio transcribed in
2.049 seconds, exactly matching the reference, with 12 word entries, 2 segments
and SRT. The harness now asserts the normalized reference comparison; any mismatch
fails the command. Cancellation returned after 2.455 seconds with confirmed cleanup. All
7 Docker CLI subprocesses emitted termination (6 exit code 0; cancelled attach
SIGKILL). Inference and cancelled containers were separately confirmed absent.
The named CUDA probe (`--rm`) and both manifest-export containers were also
confirmed absent. Final daemon inventories filtered by ancestor for both image
IDs were empty. All final-image package/model manifests were byte-for-byte equal
to the exported canonical manifests. Build command sessions also returned exit
code 0. `asr-provision-verification.json` retains the final inventory snapshot.

Review provenance evidence: `asr-provision-image-requirements.lock`,
`asr-provision-image-wheels.json`, `asr-provision-image-model.json`, and
`asr-provision-image-worker.py` are retained direct Docker exports from the final
immutable image. The verification JSON records both SHA256 values and file names
for each bytewise comparison. It also hashes the actual build-context worker
`asr-provision-work/asr-provision-worker.py`, the exported worker and the source
worker, all equal. Thus the manifest equality is locally checkable against the
archived comparison files rather than only an unbacked Boolean. The association
of those files with the image still relies on the recorded operator Docker export;
this is not a signed cryptographic image attestation. The review export container
was explicitly removed and both image ancestor inventories were empty afterwards.

An earlier 5.23-second German-text experiment is retained as
`asr-provision-smoke-de-zira-result.json` and its WAV. Its transcript was poor,
but subsequent inspection showed SAPI had silently selected Zira en-US because
no German Desktop voice was installed. It is not a reliable German accuracy
measurement. Even an exact English reference match on this one synthetic sample
would not establish production accuracy, German accuracy, robustness to real
recordings or performance at load.

## Reproduce the locked build and real tests

Run from `D:\git\alorbach\ai-model-relay` in PowerShell with local Docker access:

```powershell
Copy-Item -LiteralPath sandbox/asr/asr.py -Destination asr-provision-work/asr-provision-worker.py
Copy-Item -LiteralPath asr-provision-requirements.lock -Destination asr-provision-work/asr-provision-input.lock
docker build --platform linux/amd64 --progress plain --file asr-provision-work/asr-provision.Dockerfile --tag relay-asr-provision:tiny-locked-20261129 asr-provision-work
$asrTestImage = docker image inspect relay-asr-provision:tiny-locked-20261129 --format '{{.Id}}'
node asr-provision-smoke.js $asrTestImage
docker container ls --all --filter name=relay-asr- --format '{{.ID}} {{.Status}}'
```

The build downloads only wheels (`--only-binary`) from the official PyPI index,
requires every input hash before installation, verifies downloaded wheel bytes
again against PyPI's SHA256, then installs offline with `--require-hashes`.
Model download uses the fixed commit and checks size/hashes before the final
image is produced. Build networking is needed; inference has no networking.
The first bootstrap build resolved transitive dependencies and exported the lock;
the final recipe uses that complete lock. Rebuilds pin dependency bytes but are
not claimed to produce a bit-for-bit identical Docker image because metadata and
build timestamps may differ. The runtime always uses a full local image ID.

To reproduce only the CUDA capability check with the same local image ID:

```powershell
docker run --rm --pull never --network none --read-only --user 10001:10001 --cap-drop ALL --security-opt no-new-privileges=true --gpus device=0 --cpus 2 --memory 6g --memory-swap 6g --pids-limit 64 --log-driver none --tmpfs /tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777 --entrypoint /usr/bin/python3 $asrTestImage -c "import json,ctranslate2; print(json.dumps({'ctranslate2':ctranslate2.__version__,'cuda_devices':ctranslate2.get_cuda_device_count(),'cuda_compute_types':sorted(ctranslate2.get_supported_compute_types('cuda'))}))"
```

All model weights and wheels are in Docker image/build layers, not the workspace
or Git. Repository helpers/manifests and the small self-generated WAV fixtures
are the only task files. Images and Docker build cache are retained for review;
no unrelated image/container/cache pruning was performed. Image layers retain
downloaded wheel bytes from an earlier layer despite deletion in a later one,
so the test image uses more disk than its installed runtime alone requires.

## Limits and deployment decision

Keep the optional adapter/coordinator disabled. This experiment adds no API
wiring, service activation, capacity policy or production model choice.
GPU memory and GPU time are shared with the host and have no enforced per-job
quota. The adapter does not provide a cross-process lock or crash recovery;
those issues and concurrency/load/quality tests remain before exposure.
Timeout behavior, Docker-daemon failure, power/process crashes, GPU-driver
failure, malicious media, larger production models and real German speech were
not tested here. The 480-second cancellation fixture was stopped and was not a
successful full-duration transcription. This is a bounded successful local
CUDA inference/cancel experiment, not production acceptance.

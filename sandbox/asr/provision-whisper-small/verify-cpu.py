"""CPU-only dependency/model-load, framing and media-decoder check; no inference."""
import glob
import hashlib
import importlib.util
import io
import json
import math
import os
import pathlib
import stat
import struct
import subprocess
import time
import wave

assert os.environ.get("NVIDIA_VISIBLE_DEVICES") == "void"
assert os.environ.get("CUDA_VISIBLE_DEVICES") == ""
assert not glob.glob("/dev/nvidia*")
manifest_bytes = pathlib.Path("/opt/provision/legacy-small/model.lock.json").read_bytes()
manifest = json.loads(manifest_bytes)
model_directory = pathlib.Path("/opt/models/whisper")
directory_metadata = model_directory.stat()
assert os.geteuid() == os.getegid() == 10001
assert (directory_metadata.st_uid, directory_metadata.st_gid, stat.S_IMODE(directory_metadata.st_mode)) == (0, 0, 0o555)
assert {entry.name for entry in model_directory.iterdir()} == {item["file"] for item in manifest["files"]}
file_modes = set()
for item in manifest["files"]:
    target = model_directory / item["file"]
    assert target.is_file() and not target.is_symlink()
    metadata = target.stat()
    assert (metadata.st_uid, metadata.st_gid) == (0, 0)
    assert metadata.st_size == item["size"]
    file_modes.add(stat.S_IMODE(metadata.st_mode))
    with target.open("rb") as source:
        assert hashlib.file_digest(source, "sha256").hexdigest() == item["sha256"]
assert file_modes in ({0o444}, {0o555})
spec = importlib.util.spec_from_file_location("legacy_asr", "/opt/relay/legacy_asr.py")
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
settings = {"language": "de-DE", "reference_text": "Synthetic framing test ä文😀"}
raw = json.dumps(settings, ensure_ascii=False).encode()
stream = io.BytesIO(struct.pack(">I", len(raw)) + raw + b"audio")
assert worker.read_settings(stream) == settings and stream.read() == b"audio"
samples = b"".join(struct.pack("<h", int(1000 * math.sin(i * 2 * math.pi * 440 / 44100))) * 2 for i in range(44100))
with wave.open("/tmp/fixture.wav", "wb") as target:
    target.setnchannels(2)
    target.setsampwidth(2)
    target.setframerate(44100)
    target.writeframes(samples)
formats = {}
for extension in ["wav", "mp3"]:
    filename = "/tmp/fixture." + extension
    if extension == "mp3":
        subprocess.run(["/usr/bin/ffmpeg", "-nostdin", "-v", "error", "-y", "-i", "/tmp/fixture.wav", filename], check=True)
    with open(filename, "rb") as audio:
        duration = worker.decode_audio(audio)
    assert 0.9 < duration < 1.2
    formats[extension] = duration
from faster_whisper import WhisperModel
started = time.monotonic()
model = WhisperModel("/opt/models/whisper", device="cpu", compute_type="int8", cpu_threads=2,
                     num_workers=1, local_files_only=True)
assert model.model.device == "cpu"
print(json.dumps({"repository": manifest["repository"], "revision": manifest["revision"],
                  "model_lock_sha256": hashlib.sha256(manifest_bytes).hexdigest(),
                  "model_file_mode": format(file_modes.pop(), "04o"), "model_owner_uid": 0,
                  "model_directory_mode": format(stat.S_IMODE(directory_metadata.st_mode), "04o"),
                  "model_directory_owner_uid": directory_metadata.st_uid,
                  "runtime_uid": os.geteuid(),
                  "model_sha256_verified": True, "cpu_model_loaded": True,
                  "device": model.model.device, "compute_type": model.model.compute_type,
                  "load_seconds": round(time.monotonic() - started, 3),
                  "framing_verified": True, "decoder_formats": formats,
                  "gpu_devices_present": False, "gpu_tested": False,
                  "legacy_worker_inference_tested": False, "runtime_evidence_granted": False}))

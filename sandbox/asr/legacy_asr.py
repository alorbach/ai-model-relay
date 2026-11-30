"""Offline legacy API adapter. All paths/provider come from the immutable image."""
import json
import os
import re
import subprocess
import sys
import wave

MAX_INPUT = 20 * 1024 ** 2
MAX_OUTPUT = 8 * 1024 ** 2
MAX_SETTINGS = 256 * 1024


def read_exact(stream, count):
    data = bytearray()
    while len(data) < count:
        block = stream.read(count - len(data))
        if not block:
            raise ValueError("truncated settings")
        data.extend(block)
    return bytes(data)


def read_settings(stream):
    size = int.from_bytes(read_exact(stream, 4), "big")
    if not 0 < size <= MAX_SETTINGS:
        raise ValueError("settings limit")
    settings = json.loads(read_exact(stream, size).decode("utf-8"))
    if not isinstance(settings, dict) or set(settings) != {"language", "reference_text"}:
        raise ValueError("settings")
    language, reference = settings["language"], settings["reference_text"]
    if language is not None and (not isinstance(language, str) or not re.fullmatch(r"[a-zA-Z]{2,32}(?:-[a-zA-Z]{2,8})?", language)):
        raise ValueError("language")
    if not isinstance(reference, str) or len(reference.encode("utf-16-le")) > 65536 * 2 or re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", reference):
        raise ValueError("reference")
    return settings


def decode_audio(stream):
    data = stream.read(MAX_INPUT + 1)
    if not data or len(data) > MAX_INPUT:
        raise ValueError("input limit")
    with open("/tmp/input.media", "wb") as target:
        target.write(data)
    # Decode entirely inside the sandbox; no host ffmpeg, URLs or user flags.
    subprocess.run(["/usr/bin/ffmpeg", "-nostdin", "-v", "error", "-y",
                    "-protocol_whitelist", "file,pipe", "-i", "/tmp/input.media",
                    "-vn", "-ac", "1", "-ar", "16000", "-t", "601",
                    "-c:a", "pcm_s16le", "/tmp/audio.wav"], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=90)
    with wave.open("/tmp/audio.wav", "rb") as source:
        duration = source.getnframes() / 16000
        if not 0 < duration <= 600:
            raise ValueError("duration limit")
    return duration


def main():
    settings = read_settings(sys.stdin.buffer)
    # This small manifest is baked into each reviewed image. Request/model IDs
    # never select files, repository names, code, provider or device.
    with open("/opt/relay/model.json", encoding="utf-8") as manifest:
        provider = json.load(manifest)["provider"]
    duration = decode_audio(sys.stdin.buffer)
    with open("/tmp/result.json", "wb") as output:
        if provider == "faster-whisper":
            env = dict(os.environ, RELAY_ASR_SETTINGS=json.dumps({"language": settings["language"].split("-")[0].lower() if settings["language"] else None}))
            with open("/tmp/audio.wav", "rb") as audio:
                subprocess.run(["/usr/bin/python3", "/opt/relay/asr.py"], stdin=audio,
                               stdout=output, stderr=subprocess.DEVNULL, env=env, check=True)
        elif provider in ("qwen-asr", "qwen-aligner"):
            import torch
            if not torch.cuda.is_available():
                raise RuntimeError("CUDA required")
            request = {"audio_path": "/tmp/audio.wav", "model": "/opt/models/asr",
                       "aligner_model": "/opt/models/aligner", "allow_download": False,
                       "language": settings["language"] or "", "device_map": "cuda:0",
                       "compute_type": "bfloat16", "mode": "align" if provider == "qwen-aligner" else "transcribe",
                       "reference_text": settings["reference_text"], "chunk_seconds": 30,
                       "max_word_duration_seconds": 12}
            subprocess.run(["/usr/bin/python3", "/opt/relay/asr-qwen-runner.py"],
                           input=json.dumps(request).encode(), stdout=output,
                           stderr=subprocess.DEVNULL, check=True)
        else:
            raise ValueError("provider")
    with open("/tmp/result.json", "rb") as output:
        raw = output.read(MAX_OUTPUT + 1)
    if len(raw) > MAX_OUTPUT:
        raise ValueError("output limit")
    result = json.loads(raw)
    if provider != "faster-whisper":
        # The shared Qwen runner preserves chunking and its timestamp handling.
        # Convert its language names to the coordinator's bounded ISO contract.
        names = {"english": "en", "german": "de", "french": "fr", "spanish": "es",
                 "italian": "it", "portuguese": "pt", "dutch": "nl", "swedish": "sv",
                 "danish": "da", "finnish": "fi", "polish": "pl", "czech": "cs",
                 "greek": "el", "hungarian": "hu", "romanian": "ro", "russian": "ru",
                 "ukrainian": "uk", "chinese": "zh", "japanese": "ja", "korean": "ko",
                 "arabic": "ar", "turkish": "tr", "hindi": "hi", "thai": "th",
                 "vietnamese": "vi", "indonesian": "id", "malay": "ms", "persian": "fa",
                 "cantonese": "yue", "filipino": "fil", "macedonian": "mk"}
        language = str(result.get("language") or settings["language"] or "und").lower().split("-")[0]
        result["language"] = names.get(language, language)
        result["duration"] = duration
        result["segments"] = [{"text": item["word"], "start": item["start"], "end": item["end"]}
                              for item in result["words"]]
    encoded = json.dumps(result, ensure_ascii=False, allow_nan=False).encode()
    if len(encoded) > MAX_OUTPUT:
        raise ValueError("output limit")
    sys.stdout.buffer.write(encoded)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.stderr.write("ASR sandbox failed\n")
        sys.exit(1)

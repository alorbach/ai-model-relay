"""Offline CUDA-only worker: stdin is mono 16kHz signed 16-bit PCM WAV."""
import io
import json
import math
import os
import sys
import wave

MAX_INPUT = 20 * 1024 ** 2
MAX_OUTPUT = 8 * 1024 ** 2
MAX_SECONDS = 600


def read_audio(stream):
    data = bytearray()
    while True:
        block = stream.read(min(65536, MAX_INPUT + 1 - len(data)))
        if not block:
            break
        data.extend(block)
        if len(data) > MAX_INPUT:
            raise ValueError("audio limit")
    with wave.open(io.BytesIO(data), "rb") as source:
        count = source.getnframes()
        if (source.getnchannels() != 1 or source.getsampwidth() != 2
                or source.getframerate() != 16000 or source.getcomptype() != "NONE"
                or count <= 0 or count > MAX_SECONDS * 16000):
            raise ValueError("PCM WAV required")
        pcm = source.readframes(count)
        if len(pcm) != count * 2:
            raise ValueError("truncated audio")
        return pcm, count / 16000


def main():
    settings = json.loads(os.environ["RELAY_ASR_SETTINGS"])
    if set(settings) != {"language"}:
        raise ValueError("settings")
    pcm, duration = read_audio(sys.stdin.buffer)
    import numpy as np
    import ctranslate2
    from faster_whisper import WhisperModel
    if ctranslate2.get_cuda_device_count() < 1:
        raise RuntimeError("CUDA required")
    # Fixed, baked-in model directory; never accepts an identifier or host path.
    model = WhisperModel("/opt/models/whisper", device="cuda", device_index=0,
                         compute_type="float16", cpu_threads=2, num_workers=1,
                         local_files_only=True)
    samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    segments, info = model.transcribe(samples, language=settings["language"],
                                      beam_size=5, best_of=5, vad_filter=False,
                                      word_timestamps=True)
    words, output_segments = [], []
    def timestamp(value):
        value = float(value)
        if not math.isfinite(value) or not 0 <= value <= duration + 0.1:
            raise ValueError("timestamp")
        return value
    for segment in segments:
        text = " ".join(segment.text.split())
        if len(output_segments) >= 10000:
            raise ValueError("segment limit")
        output_segments.append({"text": text, "start": timestamp(segment.start),
                                "end": timestamp(segment.end)})
        for item in segment.words or []:
            if len(words) >= 50000:
                raise ValueError("word limit")
            words.append({"word": " ".join(item.word.split()),
                          "start": timestamp(item.start), "end": timestamp(item.end)})
    result = json.dumps({"text": " ".join(s["text"] for s in output_segments),
                         "words": words, "segments": output_segments,
                         "language": info.language, "duration": duration},
                        ensure_ascii=False, allow_nan=False).encode("utf-8")
    if len(result) > MAX_OUTPUT:
        raise ValueError("output limit")
    sys.stdout.buffer.write(result)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Never leak media, model internals, paths, or dependency stack traces.
        sys.stderr.write("ASR sandbox failed\n")
        sys.exit(1)

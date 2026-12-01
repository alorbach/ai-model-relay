"""One context-bounded Qwen forced-alignment retry for a collapsed word."""

import hashlib
import math
from pathlib import Path
import sys


DIAGNOSTIC_RUNNER_SHA256 = "eee46f4bb1664af585a132a084b6a6b337ae5b43096651551a4e8a74ff26357f"
CONTEXT_PADDING_SECONDS = 0.120
MAX_CONTEXT_SECONDS = 3
MAX_CONTEXT_CHARACTERS = 256
MAX_ANCHOR_SHIFT_SECONDS = 0.200
EPSILON = 1e-9


class AlignmentRetry:
    def __init__(self, sample_rate, collect_words):
        self.sample_rate = sample_rate
        self.collect_words = collect_words
        self.used = False

    def recover(self, words, load_samples, aligner, language):
        invalid = [i for i, word in enumerate(words) if not word["start"] < word["end"]]
        if not invalid:
            return words
        index = invalid[0]
        if (self.used or len(invalid) != 1 or not 0 < index < len(words) - 1
                or words[index]["start"] != words[index]["end"] or not aligner or not language):
            raise ValueError("Qwen alignment retry unavailable")
        self.used = True

        samples = load_samples()
        duration = len(samples) / self.sample_rate
        if not ordered_within(words, duration, allow_point=True):
            raise ValueError("Qwen alignment anchors are invalid")

        low, high = index - 1, index + 2
        anchors = words[low:high]
        text = " ".join(word["word"] for word in anchors)
        if len(text) > MAX_CONTEXT_CHARACTERS:
            raise ValueError("Qwen alignment context exceeds its bounds")
        start = max(0, round((anchors[0]["start"] - CONTEXT_PADDING_SECONDS) * self.sample_rate))
        end = min(len(samples), round((anchors[-1]["end"] + CONTEXT_PADDING_SECONDS) * self.sample_rate))
        if not 0 < end - start <= MAX_CONTEXT_SECONDS * self.sample_rate:
            raise ValueError("Qwen alignment context exceeds its bounds")

        result = aligner.align(audio=(samples[start:end], self.sample_rate), text=text, language=language)
        candidate = self.collect_words(result)
        if ([word["word"] for word in candidate] != [word["word"] for word in anchors]
                or not ordered_within(candidate, (end - start) / self.sample_rate)):
            raise ValueError("Qwen alignment retry did not yield valid intervals")

        offset = start / self.sample_rate
        recovered = [dict(word, start=round(word["start"] + offset, 3), end=round(word["end"] + offset, 3))
                     for word in candidate]
        for before, after in zip(anchors, recovered):
            if before["start"] < before["end"] and any(
                abs(before[key] - after[key]) > MAX_ANCHOR_SHIFT_SECONDS + EPSILON for key in ("start", "end")
            ):
                raise ValueError("Qwen alignment retry moved an anchor too far")
        merged = [*words[:low], *recovered, *words[high:]]
        if not ordered_within(merged, duration):
            raise ValueError("Qwen alignment retry crossed an untouched interval")
        return merged


def ordered_within(words, duration, *, allow_point=False):
    previous_end = 0
    for word in words:
        start, end = word["start"], word["end"]
        if (not math.isfinite(start) or not math.isfinite(end) or start < 0 or start < previous_end - EPSILON
                or end < start or (end == start and not allow_point) or end > duration + EPSILON):
            return False
        previous_end = end
    return True


def chunk_sample_count(chunks, index, audio_samples, sample_rate):
    start = round(chunks[index][1] * sample_rate)
    end = round(chunks[index + 1][1] * sample_rate) if index + 1 < len(chunks) else audio_samples
    return max(0, min(end, audio_samples) - start)


def patch_runner(data):
    if hashlib.sha256(data).hexdigest() != DIAGNOSTIC_RUNNER_SHA256:
        raise ValueError("unapproved Qwen diagnostic runner")
    source = data.decode("utf-8")
    replacements = {
        "import sys\n": "import sys\n\nfrom qwen_alignment_retry import AlignmentRetry, chunk_sample_count, ordered_within\n",
        "    words = collect_words_from_time_stamps(result)\n": """    words = collect_words_from_time_stamps(result)
    words = AlignmentRetry(SAMPLE_RATE, collect_words_from_time_stamps).recover(
        words, lambda: normalize_audios(request["audio_path"])[0], model,
        normalize_language(request.get("language")),
    )
""",
        "    for result, (_chunk_wav, offset_sec) in zip(results, audio_chunks):\n": """    retry = AlignmentRetry(SAMPLE_RATE, collect_words_from_time_stamps)
    for index, (result, (_chunk_wav, offset_sec)) in enumerate(zip(results, audio_chunks)):
""",
        "        words.extend(offset_words(collect_words_from_time_stamps(time_stamps), float(offset_sec)))\n": """        chunk_words = retry.recover(
            collect_words_from_time_stamps(time_stamps),
            lambda: _chunk_wav[:chunk_sample_count(audio_chunks, index, len(wav), SAMPLE_RATE)],
            model.forced_aligner, read_attr(result, "language", None) or language_request,
        )
        words.extend(offset_words(chunk_words, float(offset_sec)))
""",
        "    words, timestamp_warnings = sanitize_word_timings(words, max_word_duration)\n": """    words, timestamp_warnings = sanitize_word_timings(words, max_word_duration)
    if retry.used and not ordered_within(words, len(wav) / SAMPLE_RATE):
        raise ValueError("Qwen alignment retry crossed an audio chunk boundary")
""",
    }
    for old, new in replacements.items():
        if source.count(old) != 1:
            raise ValueError("unexpected Qwen diagnostic runner source")
        source = source.replace(old, new, 1)
    compile(source, "asr-qwen-runner.py", "exec")
    return source.encode("utf-8")


if __name__ == "__main__":
    runner = Path(sys.argv[1])
    runner.write_bytes(patch_runner(runner.read_bytes()))

"""Input boundary tests; no model, CUDA, or third-party packages needed."""
import io
import unittest
import wave
from asr import read_audio, MAX_INPUT


def wav(channels=1, width=2, rate=16000, samples=160):
    data = io.BytesIO()
    with wave.open(data, "wb") as target:
        target.setnchannels(channels)
        target.setsampwidth(width)
        target.setframerate(rate)
        target.writeframes(b"\0" * channels * width * samples)
    return data.getvalue()


class InputTests(unittest.TestCase):
    def test_pcm(self):
        pcm, duration = read_audio(io.BytesIO(wav()))
        self.assertEqual(len(pcm), 320)
        self.assertEqual(duration, 0.01)

    def test_unsupported(self):
        for options in ({"channels": 2}, {"width": 1}, {"rate": 48000}, {"samples": 0}, {"samples": 16000 * 600 + 1}):
            with self.subTest(options=options), self.assertRaises(ValueError):
                read_audio(io.BytesIO(wav(**options)))

    def test_truncated(self):
        with self.assertRaises(ValueError):
            read_audio(io.BytesIO(wav()[:-2]))

    def test_byte_limit(self):
        with self.assertRaises(ValueError):
            read_audio(io.BytesIO(b"x" * (MAX_INPUT + 1)))


if __name__ == "__main__":
    unittest.main()

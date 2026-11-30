"""Framing-only tests; no decoder, dependency import, CUDA or subprocess runs."""
import importlib.util
import io
import json
import pathlib
import struct
import unittest

spec = importlib.util.spec_from_file_location("legacy_asr", pathlib.Path(__file__).with_name("legacy_asr.py"))
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


def frame(value):
    raw = json.dumps(value, ensure_ascii=False).encode()
    return struct.pack(">I", len(raw)) + raw


class PartialStream(io.BytesIO):
    def read(self, size=-1):
        return super().read(min(size, 3))


class FramingTests(unittest.TestCase):
    def test_unicode_partial_reads_preserve_audio_boundary(self):
        value = {"language": "de-DE", "reference_text": "secret ä文😀"}
        stream = PartialStream(frame(value) + b"audio")
        self.assertEqual(worker.read_settings(stream), value)
        self.assertEqual(stream.getvalue()[stream.tell():], b"audio")

    def test_max_reference(self):
        value = {"language": None, "reference_text": "文" * 65536}
        self.assertEqual(worker.read_settings(io.BytesIO(frame(value))), value)
        value["reference_text"] = "😀" * 32769
        with self.assertRaises(ValueError):
            worker.read_settings(io.BytesIO(frame(value)))

    def test_truncated_and_oversized_frames(self):
        for raw in [b"", b"\x00\x00", struct.pack(">I", 0),
                    struct.pack(">I", worker.MAX_SETTINGS + 1),
                    struct.pack(">I", 20) + b"{}", struct.pack(">I", 1) + b"\xff"]:
            with self.subTest(raw=raw), self.assertRaises((ValueError, UnicodeError)):
                worker.read_settings(io.BytesIO(raw))

    def test_invalid_settings(self):
        for value in [[], {}, {"language": "de", "reference_text": "", "model": "/host"},
                      {"language": "../path", "reference_text": ""},
                      {"language": None, "reference_text": "bad\x00text"},
                      {"language": None, "reference_text": 123}]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                worker.read_settings(io.BytesIO(frame(value)))


if __name__ == "__main__":
    unittest.main()

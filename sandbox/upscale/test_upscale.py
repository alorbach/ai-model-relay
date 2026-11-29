"""Dependency-free contract tests; do not claim CUDA or media acceptance."""
import io
import hashlib
import json
from fractions import Fraction
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import upscale


class Contracts(unittest.TestCase):
    def frame(self, pts, duration):
        return SimpleNamespace(pts=pts, duration=duration, time_base=Fraction(1, 1000))

    def test_vfr_and_gaps_preserve_rational_timing(self):
        previous = None
        expected = [(0, 40), (40, 17), (70, 30)]
        for pts, duration in expected:
            previous = upscale.timeline_entry(self.frame(pts, duration), previous)
            self.assertEqual(previous, (pts, duration))

    def test_unsupported_timing_rejected(self):
        for frame, previous in [(self.frame(-1, 1), None), (self.frame(0, 0), None),
                                (self.frame(10, 10), (0, 20)), (self.frame(59999, 2), None),
                                (SimpleNamespace(pts=1, duration=1, time_base=Fraction(1, 30000)), None)]:
            with self.assertRaises(ValueError):
                upscale.timeline_entry(frame, previous)

    def test_staging_has_hard_limit(self):
        with patch.object(upscale, "INPUT_MAX", 8):
            output = io.BytesIO()
            upscale.copy_input(io.BytesIO(b"12345678"), output)
            self.assertEqual(output.getvalue(), b"12345678")
            with self.assertRaises(ValueError):
                upscale.copy_input(io.BytesIO(b"123456789"), io.BytesIO())
            with self.assertRaises(ValueError):
                upscale.copy_input(io.BytesIO(b""), io.BytesIO())

    def test_audio_signature_includes_timing_and_payload(self):
        class Packet:
            pts, dts, duration, time_base = 0, 0, 10, Fraction(1, 1000)

            def __bytes__(self):
                return b"PCM"

        original, changed = hashlib.sha256(), hashlib.sha256()
        packet = Packet()
        upscale.audio_signature(original, packet)
        packet.pts = packet.dts = 1
        upscale.audio_signature(changed, packet)
        self.assertNotEqual(original.digest(), changed.digest())

    def test_audio_signature_rejects_boundary_shift_collision(self):
        class Packet:
            pts, dts, duration, time_base = 0, 0, 10, Fraction(1, 1000)

            def __init__(self, payload):
                self.payload = payload

            def __bytes__(self):
                return self.payload

        timing = json.dumps(["0", "0", "1/100"], separators=(",", ":")).encode("ascii")
        original = [Packet(b"A"), Packet(timing + b"B")]
        shifted = [Packet(b"A" + timing), Packet(b"B")]
        # The former encoding is ambiguous despite equal packet counts.
        self.assertEqual(b"".join(timing + bytes(p) for p in original),
                         b"".join(timing + bytes(p) for p in shifted))

        def signature(packets):
            result = hashlib.sha256()
            for packet in packets:
                upscale.audio_signature(result, packet)
            return result.digest()

        self.assertNotEqual(signature(original), signature(shifted))

    def test_audio_rejects_invalid_timing(self):
        class Packet:
            pts, dts, duration, time_base = 0, 0, 10, Fraction(1, 1000)

            def __bytes__(self):
                return b"PCM"

        for overrides in [{"duration": 0}, {"duration": -1}, {"dts": -1},
                          {"dts": 60001}, {"pts": -1}, {"pts": 60001},
                          {"pts": 59999, "dts": 59999, "duration": 2},
                          {"dts": 1}, {"time_base": Fraction(-1, 1000)},
                          {"time_base": Fraction(0)}, {"dts": None}]:
            packet = Packet()
            for name, value in overrides.items():
                setattr(packet, name, value)
            with self.subTest(overrides=overrides), self.assertRaises(ValueError):
                upscale.audio_signature(hashlib.sha256(), packet)

    def test_output_codec_pixel_format_and_audio_contract(self):
        def fixture():
            video = SimpleNamespace(type="video", width=1024, height=1024,
                                    codec_context=SimpleNamespace(name="h264", format=SimpleNamespace(name="yuv420p")))
            audio = SimpleNamespace(type="audio", codec_context=SimpleNamespace(
                name="pcm_s16le", sample_rate=48000, layout=SimpleNamespace(channels=["L", "R"])))
            return SimpleNamespace(streams=[video, audio])

        expected = ("pcm_s16le", 48000, 2)
        self.assertEqual(len(upscale.inspect_output(fixture(), 1024, 1024, expected)), 2)
        for field, value in [("video_codec", "ffv1"), ("pixel_format", "yuv444p"),
                             ("audio_codec", "aac"), ("rate", 44100),
                             ("channels", ["M"]), ("channels", []),
                             ("channels", ["L", "R", "C"]), ("rate", 0)]:
            container = fixture()
            video_context, audio_context = [stream.codec_context for stream in container.streams]
            if field == "video_codec":
                video_context.name = value
            elif field == "pixel_format":
                video_context.format.name = value
            elif field == "audio_codec":
                audio_context.name = value
            elif field == "rate":
                audio_context.sample_rate = value
            else:
                audio_context.layout.channels = value
            with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                upscale.inspect_output(container, 1024, 1024, expected)

        with self.assertRaises(ValueError):
            upscale.inspect_output(fixture(), 1024, 1024, None)
        silent = fixture()
        silent.streams.pop()
        self.assertIsNone(upscale.inspect_output(silent, 1024, 1024, None)[1])
        with self.assertRaises(ValueError):
            upscale.inspect_output(silent, 1024, 1024, expected)


if __name__ == "__main__":
    unittest.main()

"""CPU contract doubles only: no real media parser, container, or GPU is run."""
import ast
import hashlib
import io
import json
import struct
import unittest
from fractions import Fraction
from pathlib import Path
from types import SimpleNamespace as NS


source = (Path(__file__).parents[1] / 'src' / 'upscale-video-verifier.js').read_text(encoding='utf-8')
program = source.split('String.raw`', 1)[1].rsplit('`;', 1)[0]
tree = ast.parse(program)
functions = ast.Module(body=[node for node in tree.body if isinstance(node, ast.FunctionDef)
                             and node.name in ('require', 'copy_exact', 'scan')], type_ignores=[])
namespace = dict(hashlib=hashlib, json=json, struct=struct, Fraction=Fraction)
exec(compile(functions, '<video verifier contract>', 'exec'), namespace)


class Packet:
    def __init__(self, stream, frames=(), payload=b'PCM'):
        self.stream, self.frames, self.payload = stream, frames, payload
        self.size, self.pts, self.dts, self.duration, self.time_base = len(payload), 0, 0, 40, Fraction(1, 1000)

    def decode(self):
        return iter(self.frames)

    def __bytes__(self):
        return self.payload


class Media:
    def __init__(self, streams, packets):
        self.streams, self.packets = streams, packets

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def demux(self):
        return iter(self.packets)


class Contracts(unittest.TestCase):
    def fixture(self):
        self.video = NS(type='video', width=32, height=32,
                        codec_context=NS(name='h264', format=NS(name='yuv420p')))
        self.frame = NS(width=32, height=32, pts=0, duration=40, time_base=Fraction(1, 1000))
        self.packet = Packet(self.video, [self.frame])
        self.media = Media([self.video], [self.packet])
        namespace['av'] = NS(open=lambda *args, **kwargs: self.media)

    def setUp(self):
        self.fixture()

    def scan(self, output=False):
        return namespace['scan']('synthetic', output)

    def test_positive_contract_and_exact_boundaries(self):
        self.assertEqual(self.scan()[:3], (32, 32, [(0, 40)]))
        self.video.width = self.frame.width = 512
        self.video.height = self.frame.height = 512
        self.frame.pts = 59960
        self.assertEqual(self.scan()[2], [(59960, 40)])
        self.video.width = self.frame.width = 2048
        self.video.height = self.frame.height = 2048
        self.scan(True)

    def test_dimension_codec_and_dynamic_frame_limits(self):
        for obj, field, value in [('video', 'width', 514), ('video', 'height', 31),
                                  ('video', 'width', 0), ('frame', 'width', 34),
                                  ('frame', 'height', 34)]:
            with self.subTest(obj=obj, field=field, value=value):
                self.fixture()
                setattr(getattr(self, obj), field, value)
                with self.assertRaises(ValueError):
                    self.scan()
        for codec in ('hevc', 'vp9', 'rawvideo'):
            self.fixture()
            self.video.codec_context.name = codec
            with self.assertRaises(ValueError):
                self.scan()
        self.fixture()
        self.video.codec_context.format.name = 'yuv444p'
        with self.assertRaises(ValueError):
            self.scan(True)

    def test_timestamp_and_duration_limits(self):
        for field, value in [('pts', None), ('pts', -1), ('pts', 60000),
                             ('duration', 0), ('duration', -1),
                             ('time_base', Fraction(1, 30000)), ('time_base', Fraction(0))]:
            with self.subTest(field=field, value=value):
                self.fixture()
                setattr(self.frame, field, value)
                with self.assertRaises(ValueError):
                    self.scan()
        self.fixture()
        self.packet.frames = [self.frame, self.frame]
        with self.assertRaises(ValueError):
            self.scan()  # duplicate/overlapping presentation timestamps

    def test_frame_count_limit(self):
        self.packet.frames = [NS(width=32, height=32, pts=i, duration=1, time_base=Fraction(1, 1000))
                              for i in range(1800)]
        self.assertEqual(len(self.scan()[2]), 1800)
        self.packet.frames.append(NS(width=32, height=32, pts=1800, duration=1, time_base=Fraction(1, 1000)))
        with self.assertRaises(ValueError):
            self.scan()

    def test_stream_and_packet_limits(self):
        self.media.streams.append(NS(type='subtitle'))
        with self.assertRaises(ValueError):
            self.scan()
        self.fixture()
        self.packet.size = 4 * 1024 ** 2 + 1
        with self.assertRaises(ValueError):
            self.scan()
        self.fixture()
        self.packet.frames = []
        with self.assertRaises(ValueError):
            self.scan()

    def audio(self):
        context = NS(name='pcm_s16le', sample_rate=48000, layout=NS(channels=[1, 2]))
        stream = NS(type='audio', codec_context=context)
        packet = Packet(stream)
        self.media.streams.append(stream)
        self.media.packets.append(packet)
        return context, packet

    def test_audio_properties_timing_payload_and_count_are_bound(self):
        _, packet = self.audio()
        baseline = self.scan()
        packet.payload = b'changed'
        self.assertNotEqual(self.scan()[-1], baseline[-1])
        packet.payload = b'PCM'
        packet.pts = packet.dts = 1
        self.assertNotEqual(self.scan()[-1], baseline[-1])
        for field, value in [('duration', 0), ('pts', -1), ('dts', 2), ('pts', None)]:
            self.fixture()
            _, packet = self.audio()
            setattr(packet, field, value)
            with self.assertRaises(ValueError):
                self.scan()
        for field, value in [('name', 'aac'), ('sample_rate', 48001), ('sample_rate', 0)]:
            self.fixture()
            context, _ = self.audio()
            setattr(context, field, value)
            with self.assertRaises(ValueError):
                self.scan()
        self.fixture()
        _, packet = self.audio()
        self.media.packets.extend([packet] * 10000)
        with self.assertRaises(ValueError):
            self.scan()

    def test_truncated_framed_source(self):
        target = io.BytesIO()
        namespace['copy_exact'](io.BytesIO(b'abc'), target, 3)
        self.assertEqual(target.getvalue(), b'abc')
        with self.assertRaises(ValueError):
            namespace['copy_exact'](io.BytesIO(b'ab'), io.BytesIO(), 3)


if __name__ == '__main__':
    unittest.main()

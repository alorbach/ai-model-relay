"""Pure checks on synthetic metadata/boxes; no host media decoder execution."""
import copy
import io
import importlib.util
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('encode_verify', Path(__file__).parents[1] / 'sandbox' / 'encode' / 'verify.py')
verifier = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verifier)
SETTINGS = {'preset': 'h264-nvenc', 'width': 1920, 'duration_seconds': 10}
MOVIE = {'start_time': '0', 'duration': '10'}
VIDEO = {'codec_type': 'video', 'codec_name': 'h264', 'pix_fmt': 'yuv420p', 'width': 1920, 'height': 1080,
         'nb_read_frames': '300', 'avg_frame_rate': '30/1', 'start_time': '0.0', 'duration': '10.0'}
AUDIO = {'codec_type': 'audio', 'codec_name': 'aac', 'channels': 2, 'sample_rate': '48000',
         'nb_read_frames': '470', 'start_time': '0', 'duration': '10.0'}


class Verification(unittest.TestCase):
    def test_each_decoded_frame(self):
        video = dict(VIDEO, nb_read_frames='2')
        first = b'media_type=video|best_effort_timestamp_time=0.0|width=1920|height=1080|pix_fmt=yuv420p\n'
        second = first.replace(b'=0.0|', b'=0.033333|')
        def check(data, code=0):
            process = Mock(stdout=io.BytesIO(data))
            process.wait.return_value = code
            process.poll.return_value = code
            with patch.object(verifier.subprocess, 'Popen', return_value=process):
                verifier.check_frames(['synthetic'], [video], SETTINGS)
        check(first + second)
        for invalid in [first, first + first, first + second + second, first + second.replace(b'width=1920', b'width=3840'),
                        first + second.replace(b'=0.033333|', b'=11.0|'), b'x' * 4097]:
            with self.assertRaises(ValueError):
                check(invalid)
        with self.assertRaises(ValueError):
            check(first + second, 1)

    def test_valid_streams(self):
        verifier.check_streams({'streams': [VIDEO], 'format': MOVIE}, SETTINGS)
        verifier.check_streams({'streams': [VIDEO, AUDIO], 'format': MOVIE}, SETTINGS)

    def test_reject_stream_metadata(self):
        for key, value in [('codec_name', 'vp9'), ('width', 1922), ('height', 2162), ('width', 1919),
                           ('pix_fmt', 'yuv444p'), ('nb_read_frames', '0'), ('nb_read_frames', '144001'),
                           ('avg_frame_rate', '1000/1'), ('duration', 'nan'), ('duration', '10.3'),
                           ('start_time', '-1'), ('start_time', '2')]:
            video = copy.deepcopy(VIDEO)
            video[key] = value
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                verifier.check_streams({'streams': [video], 'format': MOVIE}, SETTINGS)
        for streams in [[], [VIDEO, VIDEO], [VIDEO, AUDIO, AUDIO], [VIDEO, {'codec_type': 'subtitle'}], [AUDIO]]:
            with self.assertRaises(ValueError):
                verifier.check_streams({'streams': streams, 'format': MOVIE}, SETTINGS)
        for key, value in [('codec_name', 'mp3'), ('sample_rate', '384000'), ('channels', 9), ('nb_read_frames', '0')]:
            audio = copy.deepcopy(AUDIO)
            audio[key] = value
            with self.assertRaises(ValueError):
                verifier.check_streams({'streams': [VIDEO, audio], 'format': MOVIE}, SETTINGS)

    def test_movie_timeline(self):
        for movie in [{}, {'start_time': '0', 'duration': 'nan'}, {'start_time': '0', 'duration': '10.3'},
                      {'start_time': '0', 'duration': '9'}, {'start_time': 'nan', 'duration': '10'},
                      {'start_time': '-1', 'duration': '10'}, {'start_time': '0.2', 'duration': '10'}]:
            with self.subTest(movie=movie), self.assertRaises(ValueError):
                verifier.check_streams({'streams': [VIDEO], 'format': movie}, SETTINGS)
        video = dict(VIDEO, start_time='0.1')
        verifier.check_streams({'streams': [video], 'format': {'start_time': '0.1', 'duration': '10'}}, SETTINGS)
        with self.assertRaises(ValueError):
            verifier.check_streams({'streams': [video], 'format': MOVIE}, SETTINGS)

    def test_top_level_boxes(self):
        def box(kind):
            return struct.pack('>I4s', 12, kind) + b'abcd'
        valid = b''.join(box(k) for k in [b'ftyp', b'moov', b'moof', b'mdat', b'mfra'])
        with tempfile.TemporaryDirectory() as directory:
            media = Path(directory) / 'synthetic'
            media.write_bytes(valid)
            verifier.check_boxes(media)
            for invalid in [valid[:-1], valid + b'junk', valid + box(b'ftyp'), valid.replace(b'moov', b'junk'),
                            box(b'ftyp') + box(b'moov') + box(b'mdat'),
                            box(b'ftyp') + box(b'moov') + box(b'moof')]:
                media.write_bytes(invalid)
                with self.assertRaises(ValueError):
                    verifier.check_boxes(media)


if __name__ == '__main__':
    unittest.main()

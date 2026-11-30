"""Own synthetic media only; executed inside the pinned CPU-only container."""
import glob
import hashlib
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
from fractions import Fraction

import av
import numpy as np

assert sys.platform == 'linux' and os.getuid() == 10001
assert os.environ.get('NVIDIA_VISIBLE_DEVICES') == 'void'
assert not glob.glob('/dev/nvidia*')
verifier = sys.stdin.read()


def fixture(path, size=32, codec='ffv1', extra_video=False, audio_count=0,
            audio_rate=48000, late=False):
    with av.open(str(path), 'w', format='matroska') as output:
        videos = []
        for _ in range(2 if extra_video else 1):
            stream = output.add_stream(codec, rate=25)
            stream.width = stream.height = size
            stream.pix_fmt = 'yuv420p'
            stream.time_base = stream.codec_context.time_base = Fraction(1, 1000)
            stream.codec_context.thread_count = 1
            if codec == 'libx264':
                stream.options = {'preset': 'ultrafast', 'tune': 'zerolatency', 'bf': '0'}
            videos.append(stream)
        audios = []
        for _ in range(audio_count):
            sound = output.add_stream('pcm_s16le', rate=audio_rate)
            sound.layout = 'mono'
            audios.append(sound)
        for index in range(3):
            pts = index * 40 + (60000 if late else 0)
            for stream in videos:
                frame = av.VideoFrame.from_ndarray(np.full((size, size, 3), 64 + index * 32, dtype=np.uint8), format='bgr24')
                frame.pts, frame.time_base = pts, Fraction(1, 1000)
                for packet in stream.encode(frame):
                    packet.duration = 40
                    output.mux(packet)
            for sound in audios:
                data = ((np.arange(audio_rate * 40 // 1000) * 997 + index) % 32767).astype(np.int16)[None, :]
                frame = av.AudioFrame.from_ndarray(data, format='s16', layout='mono')
                frame.sample_rate = audio_rate
                frame.pts, frame.time_base = pts * audio_rate // 1000, Fraction(1, audio_rate)
                for packet in sound.encode(frame):
                    output.mux(packet)
        for stream in videos + audios:
            for packet in stream.encode():
                packet.duration = 40 if stream in videos else packet.duration
                output.mux(packet)
    return path.read_bytes()


cases = []
with tempfile.TemporaryDirectory(dir='/tmp') as root:
    root = Path(root)
    script = root / 'verifier.py'
    script.write_text(verifier)
    for name, options, mutation, expected in [
        ('valid-silent', {}, None, True),
        ('valid-pcm', {'audio_count': 1}, None, True),
        ('valid-silent-4x', {}, None, True),
        ('valid-pcm-4x', {'audio_count': 1}, None, True),
        ('corrupt-source', {}, 'corrupt', False),
        ('truncated-source', {}, 'truncate', False),
        ('extra-video-stream', {'extra_video': True}, None, False),
        ('extra-audio-stream', {'audio_count': 2}, None, False),
        ('unsupported-audio-rate', {'audio_count': 1, 'audio_rate': 96000}, None, False),
        ('dimension-over-limit', {'size': 514}, None, False),
        ('timeline-over-limit', {'late': True}, None, False),
        ('corrupt-output', {}, 'bad-output', False),
    ]:
        record = {'case': name, 'expected_accept': expected}
        try:
            scale = 4 if name.endswith('-4x') else 2
            source = fixture(root / 'source.mkv', **options)
            target = fixture(root / 'target.mkv', size=32 * scale, codec='libx264', audio_count=1 if name.startswith('valid-pcm') else 0)
            if mutation == 'corrupt':
                source = b'not matroska'
            elif mutation == 'truncate':
                source = source[:16]
            elif mutation == 'bad-output':
                target = b'not matroska'
            result = subprocess.run([sys.executable, '-I', str(script), str(scale)],
                                    input=struct.pack('>I', len(source)) + source + target,
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10,
                                    env={'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent',
                                         'OMP_NUM_THREADS': '1', 'OPENBLAS_NUM_THREADS': '1'})
            accepted = result.returncode == 0 and result.stdout == b'RELAY_UPSCALE_VIDEO_OK\n'
            rejected = result.returncode == 1 and result.stdout == b'' and result.stderr == b'upscale_verification_failed\n'
            record.update(scale=scale, exit_code=result.returncode, stdout_bytes=len(result.stdout), stderr_bytes=len(result.stderr),
                          source_bytes=len(source), output_bytes=len(target),
                          source_sha256=hashlib.sha256(source).hexdigest(), output_sha256=hashlib.sha256(target).hexdigest(),
                          passed=accepted if expected else rejected)
        except Exception as error:
            record.update(passed=False, error_class=type(error).__name__)
        cases.append(record)
report = {'state': 'passed' if all(case['passed'] for case in cases) else 'failed_closed',
          'scope': 'CPU synthetic real PyAV media decoding only; no CUDA or production shared queue evidence',
          'no_nvidia_devices': True, 'pyav': av.__version__,
          'ffmpeg': {key: list(value) for key, value in av.library_versions.items()},
          'verifier_sha256': hashlib.sha256(verifier.encode()).hexdigest(), 'cases': cases}
print(json.dumps(report))
sys.exit(0 if report['state'] == 'passed' else 1)

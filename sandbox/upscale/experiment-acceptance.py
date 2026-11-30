"""Synthetic acceptance, run solely in the isolated image with GPU passthrough."""
import hashlib
import json
from pathlib import Path
import tempfile
import sys

import av
import numpy as np
import torch

import experiment
import upscale

TIMELINE = [(0, 40), (40, 80), (120, 40), (160, 120)]


def fixture(path, audio=True):
    with av.open(str(path), 'w', format='matroska') as output:
        video = output.add_stream('ffv1', rate=25)
        video.width = video.height = 32
        video.pix_fmt = 'yuv420p'
        video.codec_context.thread_count = 2
        video.time_base = video.codec_context.time_base = upscale.MS
        sound = output.add_stream('pcm_s16le', rate=48000) if audio else None
        if sound:
            sound.layout = 'mono'
        for index, (pts, duration) in enumerate(TIMELINE):
            image = np.zeros((32, 32, 3), dtype=np.uint8)
            image[:, :, index % 3] = 64 + index * 40
            frame = av.VideoFrame.from_ndarray(image, format='bgr24')
            frame.pts, frame.time_base = pts, upscale.MS
            for packet in video.encode(frame):
                packet.duration = duration
                output.mux(packet)
            if sound:
                samples = duration * 48
                # Non-silent PCM ensures audio payload checks are meaningful.
                data = ((np.arange(samples) * 997 + index * 193) % 32767).astype(np.int16)[None, :]
                audio_frame = av.AudioFrame.from_ndarray(data, format='s16', layout='mono')
                audio_frame.sample_rate = 48000
                audio_frame.pts, audio_frame.time_base = pts * 48, upscale.Fraction(1, 48000)
                for packet in sound.encode(audio_frame):
                    output.mux(packet)
        for packet in video.encode():
            output.mux(packet)
        if sound:
            for packet in sound.encode():
                output.mux(packet)


def main():
    experiment.preflight()
    upscale.require(torch.cuda.is_available())
    results = []
    with tempfile.TemporaryDirectory(dir='/tmp') as directory:
        directory = Path(directory)
        for has_audio in (True, False):
            source = directory / f'source-{has_audio}.mkv'
            fixture(source, has_audio)
            # Confirm the fixture itself really exposes the requested VFR timing.
            with av.open(str(source)) as incoming:
                incoming.streams.video[0].codec_context.thread_count = 2
                timings = [upscale.timeline_entry(frame, None) for frame in incoming.decode(video=0)]
            upscale.require(timings == TIMELINE)
            for scale in (2, 4):
                torch.cuda.reset_peak_memory_stats()
                runner = experiment.runner_for(scale)
                target = directory / f'output-{has_audio}-{scale}.mkv'
                upscale.transcode(source, target, scale, runner.enhance, av)
                torch.cuda.synchronize()
                results.append({'scale': scale, 'audio': has_audio, 'frames': len(TIMELINE),
                                'timeline_ms': TIMELINE, 'size': target.stat().st_size,
                                'sha256': upscale.weight_digest(target),
                                'peak_cuda_bytes': torch.cuda.max_memory_allocated()})
                del runner
                torch.cuda.empty_cache()
    print(json.dumps({'state': 'passed', 'gpu': torch.cuda.get_device_name(), 'torch': torch.__version__,
                      'cuda': torch.version.cuda, 'pyav': av.__version__,
                      'ffmpeg': {name: version for name, version in av.library_versions.items()}, 'cases': results}))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(json.dumps({'state': 'failed_closed', 'error_class': type(error).__name__, 'detail': str(error)}))
        sys.exit(1)

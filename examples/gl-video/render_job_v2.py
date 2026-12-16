"""Build a WGL v2 plan with stereo audio and eight procedural textures."""
import argparse
import json
import math
import os
import struct
import subprocess
from pathlib import Path

import numpy as np
import soundfile as sf

HERE = Path(__file__).resolve().parent
FPS, WIDTH, HEIGHT = 60, 3840, 2160
TEX_SIZE, TEX_COUNT = 4096, 8


def load_audio(params):
    name = params.get('audio_file')
    if name is None:
        rate = 48000
        t = np.arange(rate * 10, dtype=np.float64) / rate
        return np.column_stack((0.5 * np.sin(2 * np.pi * 440 * t),
                                0.5 * np.sin(2 * np.pi * 880 * t))).astype(np.float32), rate
    # Paths are always relative to the project root.
    if not isinstance(name, str) or Path(name).is_absolute() or '\\' in name:
        raise ValueError('audio_file must be a relative WAV or FLAC project path')
    candidate = (HERE / name).resolve()
    if not candidate.is_relative_to(HERE):
        raise ValueError('audio_file must stay inside the project')
    suffix = candidate.suffix.lower()
    demuxer = {'.mp4': 'mov', '.m4a': 'mov', '.aac': 'aac', '.ogg': 'ogg', '.opus': 'ogg'}.get(suffix)
    if demuxer:
        # Decode only for the envelope and PCM plan. Copy mode muxes the original track.
        raw = subprocess.check_output([
            '/usr/bin/ffmpeg', '-v', 'error', '-nostdin', '-protocol_whitelist', 'file',
            '-f', demuxer, '-i', str(candidate), '-map', '0:a:0', '-t', str(params.get('duration_sec', 10)),
            '-ar', '48000', '-ac', '2', '-f', 's16le', 'pipe:1'
        ])
        if not raw:
            raise ValueError('empty audio track')
        return np.frombuffer(raw, dtype='<i2').reshape(-1, 2).astype(np.float32) / 32768, 48000
    if suffix not in ('.wav', '.flac'):
        raise ValueError('audio_file must be a relative WAV or FLAC project path')
    with sf.SoundFile(candidate) as source:
        if source.channels != 2 or source.samplerate not in (44100, 48000) or source.frames < 1:
            raise ValueError('audio must be stereo at 44100 or 48000 Hz and nonempty')
        samples = source.read(frames=math.ceil(params.get('duration_sec', 10) * source.samplerate),
                              dtype='float32', always_2d=True)
        rate = source.samplerate
    if not np.isfinite(samples).all():
        raise ValueError('audio samples must be finite')
    return np.clip(samples, -1, 1), rate


def bass_values(audio, rate, frames):
    mono = audio.mean(axis=1)
    window = np.hanning(2048)
    freq = np.fft.rfftfreq(len(window), 1 / rate)
    band = (freq >= 30) & (freq <= 180)
    offsets = np.arange(len(window))
    bass = np.empty(frames, dtype='<f4')
    for frame in range(frames):
        start = int(frame * rate / FPS)
        data = mono[(start + offsets) % len(mono)] * window
        bass[frame] = np.sqrt(np.mean(np.abs(np.fft.rfft(data)[band]) ** 2))
    peak = float(np.percentile(bass, 95))
    if peak > 1e-8:
        bass = np.clip(bass / peak, 0, 1).astype('<f4')
    return bass


def write_textures(output):
    # Generate row blocks to keep memory independent of total texture size.
    x = np.arange(TEX_SIZE, dtype=np.uint32)[None, :]
    for index in range(TEX_COUNT):
        for start in range(0, TEX_SIZE, 64):
            y = np.arange(start, start + 64, dtype=np.uint32)[:, None]
            tile = np.empty((64, TEX_SIZE, 4), dtype=np.uint8)
            tile[:, :, 0] = (x // (16 + index * 8) * (31 + index * 5) + index * 29) % 256
            tile[:, :, 1] = (y // (16 + index * 8) * (47 + index * 3) + index * 37) % 256
            tile[:, :, 2] = ((x // 32 ^ y // 32) * (13 + index * 4) + index * 53) % 256
            tile[:, :, 3] = 255
            output.write(tile.tobytes())


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--params', required=True)
    args = parser.parse_args()
    with open(args.params, encoding='utf-8') as stream:
        params = json.load(stream)
    if not isinstance(params, dict):
        raise ValueError('params must be an object')
    duration = params.get('duration_sec', 10)
    if isinstance(duration, bool) or not isinstance(duration, (int, float)) or not math.isfinite(duration) or not 1 <= duration <= 600:
        raise ValueError('duration_sec must be between 1 and 600')
    if (os.environ.get('RELAY_GL_VIDEO_MODE') != 'wgl-plan'
            or os.environ.get('RELAY_GL_VIDEO_WIDTH') != str(WIDTH)
            or os.environ.get('RELAY_GL_VIDEO_HEIGHT') != str(HEIGHT)
            or os.environ.get('RELAY_GL_VIDEO_FPS') != str(FPS)
            or os.environ.get('RELAY_GL_VIDEO_OUTPUT_FORMAT') != 'mp4'
            or float(os.environ['RELAY_GL_VIDEO_DURATION_SEC']) != duration):
        raise ValueError('requires matching WGL 3840x2160 60fps MP4 job parameters')
    frames = math.floor(duration * FPS + 0.5)
    audio, rate = load_audio(params)
    sample_count = math.floor(duration * rate + 0.5)
    bass = bass_values(audio, rate, frames)
    # Four vec4 values; the shader displays each in a distinct test area.
    colors = struct.pack('<13f', 1, 0, 1, 0, 1, 0, 0, 1, 1, 1, 1, 1, 1)
    with open(args.out, 'xb') as output:
        output.write(struct.pack('<4sII', b'GLV2', rate, TEX_COUNT))
        for _ in range(TEX_COUNT):
            output.write(struct.pack('<III', TEX_SIZE, TEX_SIZE, 2))  # linear, nearest, clamp, no mipmaps
        output.write(bass.tobytes())
        for frame in range(frames):
            level = float(120 <= frame % 240 < 180)
            output.write(struct.pack('<3f', level, level, level))
            output.write(colors)
        write_textures(output)
        # Repeat or trim audio to the requested sample count, preserving channels.
        for start in range(0, sample_count, 65536):
            count = min(65536, sample_count - start)
            block = audio[np.arange(start, start + count) % len(audio)]
            pcm = np.rint(np.clip(block, -1, 32767 / 32768) * 32768).astype('<i2')
            output.write(pcm.tobytes())


if __name__ == '__main__':
    main()

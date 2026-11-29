"""Independent CPU-only MP4 verifier. No encoder imports and no GPU access.

Validates the fragmented-MP4 structure, bounded tracks and decoded frames, then
fully software-decodes every permitted stream. Never run this on the host.
"""
import json
import math
import os
import struct
import subprocess
import sys
import tempfile
import threading
from fractions import Fraction

MAX_BYTES = 512 * 1024 ** 2
MAX_FRAMES = 144000


def check_boxes(source):
    size = os.path.getsize(source)
    if not 32 <= size <= MAX_BYTES:
        raise ValueError('file size')
    seen = {'ftyp': 0, 'moov': 0, 'moof': 0, 'mdat': 0}
    count = 0
    previous = None
    with open(source, 'rb') as media:
        offset = 0
        while offset < size:
            count += 1
            if count > 2 * MAX_FRAMES + 16 or size - offset < 8:
                raise ValueError('box limit')
            media.seek(offset)
            length, kind = struct.unpack('>I4s', media.read(8))
            header = 8
            if length == 1:
                if size - offset < 16:
                    raise ValueError('box header')
                length = struct.unpack('>Q', media.read(8))[0]
                header = 16
            # Only the top-level forms emitted by our fragmented MP4 muxer.
            if kind not in (b'ftyp', b'moov', b'moof', b'mdat', b'mfra', b'free') or length <= header or offset + length > size:
                raise ValueError('box structure')
            name = kind.decode('ascii')
            if count == 1 and name != 'ftyp':
                raise ValueError('missing ftyp')
            if name == 'moov' and (seen['ftyp'] != 1 or seen['moof']):
                raise ValueError('moov order')
            if name == 'moof' and (seen['moov'] != 1 or seen['moof'] != seen['mdat']):
                raise ValueError('fragment order')
            if name == 'mdat' and previous != 'moof':
                raise ValueError('fragment data')
            if name in seen:
                seen[name] += 1
            if seen['ftyp'] > 1 or seen['moov'] > 1:
                raise ValueError('duplicate header')
            previous = name
            offset += length
    if seen['ftyp'] != 1 or seen['moov'] != 1 or not seen['moof'] or seen['moof'] != seen['mdat']:
        raise ValueError('missing fragments')


def bounded_probe(command):
    process = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    timer = threading.Timer(600, process.kill)
    timer.daemon = True
    timer.start()
    try:
        data = process.stdout.read(65537)
        if len(data) > 65536 or process.wait() != 0:
            raise ValueError('probe failed or too large')
        return json.loads(data)
    finally:
        timer.cancel()
        process.stdout.close()
        if process.poll() is None:
            process.kill()
        process.wait()


def check_streams(probe, settings):
    streams = probe.get('streams', [])
    video = [s for s in streams if s.get('codec_type') == 'video']
    audio = [s for s in streams if s.get('codec_type') == 'audio']
    if len(video) != 1 or len(audio) > 1 or len(streams) != len(video) + len(audio):
        raise ValueError('tracks')
    v = video[0]
    codec = {'h264-nvenc': 'h264', 'hevc-nvenc': 'hevc'}[settings['preset']]
    if v.get('codec_name') != codec or v.get('pix_fmt') != 'yuv420p':
        raise ValueError('codec')
    width, height = v.get('width'), v.get('height')
    if type(width) is not int or type(height) is not int or not 2 <= width <= settings['width'] or not 2 <= height <= 2160 or width % 2 or height % 2:
        raise ValueError('dimensions')
    if not 1 <= int(v.get('nb_read_frames', -1)) <= MAX_FRAMES or not 0 < Fraction(v['avg_frame_rate']) <= 240:
        raise ValueError('frame count/rate')
    maximum_duration = settings['duration_seconds'] + 0.25
    movie = probe.get('format', {})
    movie_duration = float(movie.get('duration', 'nan'))
    movie_start = float(movie.get('start_time', 'nan'))
    if not math.isfinite(movie_duration) or not 0 < movie_duration <= maximum_duration or not math.isfinite(movie_start) or not 0 <= movie_start <= 0.25 or movie_start + movie_duration > maximum_duration:
        raise ValueError('movie timeline')
    track_starts, track_ends = [], []
    for stream in streams:
        duration = float(stream.get('duration', 'nan'))
        start = float(stream.get('start_time', 'nan'))
        if not math.isfinite(duration) or not 0 < duration <= maximum_duration or not math.isfinite(start) or not 0 <= start <= 0.25 or start + duration > maximum_duration:
            raise ValueError('stream timeline')
        track_starts.append(start)
        track_ends.append(start + duration)
    if abs(movie_start - min(track_starts)) > 0.001 or abs(movie_start + movie_duration - max(track_ends)) > 0.25:
        raise ValueError('movie/track timeline mismatch')
    for a in audio:
        if a.get('codec_name') != 'aac' or not 1 <= int(a.get('channels', 0)) <= 8 or not 8000 <= int(a.get('sample_rate', 0)) <= 192000 or not 1 <= int(a.get('nb_read_frames', -1)) <= 120000:
            raise ValueError('audio')


def check_frames(command, streams, settings):
    """Inspect every decoded frame with bounded records and monotone timestamps."""
    video = next(s for s in streams if s['codec_type'] == 'video')
    expected = {kind: sum(int(s['nb_read_frames']) for s in streams if s['codec_type'] == kind) for kind in ('video', 'audio')}
    counts = {'video': 0, 'audio': 0}
    previous = {'video': -1.0, 'audio': -1.0}
    process = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    timer = threading.Timer(600, process.kill)
    timer.daemon = True
    timer.start()
    records = 0
    try:
        while True:
            line = process.stdout.readline(4097)
            if not line:
                break
            records += 1
            if len(line) > 4096 or not line.endswith(b'\n') or records > 2 * (MAX_FRAMES + 120000) + 16:
                raise ValueError('frame record limit')
            if not line.strip():
                continue
            frame = {}
            for entry in line.decode('ascii').strip().rstrip('|').split('|'):
                key, value = entry.split('=', 1)
                if key in frame:
                    raise ValueError('duplicate frame field')
                frame[key] = value
            kind = frame.get('media_type')
            if kind not in counts:
                raise ValueError('frame type')
            counts[kind] += 1
            if counts[kind] > expected[kind]:
                raise ValueError('frame count')
            timestamp = float(frame.get('best_effort_timestamp_time', 'nan'))
            if not math.isfinite(timestamp) or not 0 <= timestamp <= settings['duration_seconds'] + 0.25 or timestamp <= previous[kind]:
                raise ValueError('frame timestamp')
            previous[kind] = timestamp
            if kind == 'video' and (int(frame.get('width', 0)) != video['width'] or int(frame.get('height', 0)) != video['height'] or frame.get('pix_fmt') != 'yuv420p'):
                raise ValueError('frame dimensions/format')
            if kind == 'audio' and not 1 <= int(frame.get('nb_samples', 0)) <= 8192:
                raise ValueError('audio frame samples')
        if process.wait() != 0 or counts != expected:
            raise ValueError('frame decode incomplete')
    finally:
        timer.cancel()
        process.stdout.close()
        if process.poll() is None:
            process.kill()
        process.wait()


def verify(source, settings):
    check_boxes(source)
    common = ['-v', 'error', '-max_alloc', '67108864', '-protocol_whitelist', 'file', '-format_whitelist', 'mov', '-f', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0', '-threads', '2', '-max_pixels', '8294400']
    probe = bounded_probe(['/usr/bin/ffprobe', *common, '-count_frames', '-show_entries',
                           'stream=codec_type,codec_name,pix_fmt,width,height,nb_read_frames,avg_frame_rate,start_time,duration,channels,sample_rate:format=start_time,duration', '-of', 'json', source])
    check_streams(probe, settings)
    check_frames(['/usr/bin/ffprobe', *common, '-show_frames', '-show_entries',
                  'frame=media_type,width,height,pix_fmt,best_effort_timestamp_time,nb_samples:frame_side_data=',
                  '-of', 'compact=p=0:nk=0', source], probe['streams'], settings)
    # No -t truncation or stream omission: all audio and video must decode.
    subprocess.run(['/usr/bin/ffmpeg', '-nostdin', '-xerror', '-err_detect', 'explode', *common,
                    '-hwaccel', 'none', '-i', source, '-map', '0:v', '-map', '0:a?', '-threads', '2', '-f', 'null', '-'],
                   check=True, timeout=600, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def main():
    settings = json.loads(os.environ['RELAY_ENCODE_SETTINGS'])
    if settings.get('preset') not in ('h264-nvenc', 'hevc-nvenc') or type(settings.get('width')) is not int or not 64 <= settings['width'] <= 3840 or settings['width'] % 2 or type(settings.get('duration_seconds')) not in (int, float) or not 0 < settings['duration_seconds'] <= 600:
        raise ValueError('settings')
    with tempfile.TemporaryDirectory(prefix='verify-', dir='/tmp') as directory:
        source = os.path.join(directory, 'media.mp4')
        size = 0
        with open(source, 'xb') as target:
            while True:
                chunk = sys.stdin.buffer.read(65536)
                if not chunk:
                    break
                size += len(chunk)
                if size > MAX_BYTES:
                    raise ValueError('input limit')
                target.write(chunk)
        verify(source, settings)
    print('RELAY_ENCODE_VIDEO_OK', flush=True)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('verification failed', file=sys.stderr)
        sys.exit(1)

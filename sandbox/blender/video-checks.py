"""Bounded subprocess output and strict constant-frame-rate metadata checks."""
import json
import subprocess
import threading
from fractions import Fraction


def bounded_probe(command, maximum=262144, timeout=120):
    process = subprocess.Popen(command, stdout=subprocess.PIPE)
    timer = threading.Timer(timeout, process.kill)
    timer.daemon = True
    timer.start()
    data = bytearray()
    try:
        while True:
            # Detect overflow using at most one byte beyond the explicit bound.
            block = process.stdout.read(min(65536, maximum + 1 - len(data)))
            if not block:
                break
            data.extend(block)
            if len(data) > maximum:
                raise RuntimeError('Probe output limit')
        if process.wait() != 0:
            raise RuntimeError('Probe failed or timed out')
        return json.loads(data)
    finally:
        timer.cancel()
        process.stdout.close()
        if process.poll() is None:
            process.kill()
        process.wait()


def verify_metadata(probe, settings):
    count = (settings['frame_end'] - settings['frame_start']) // settings['frame_step'] + 1
    streams = probe.get('streams', [])
    frames = probe.get('frames', [])
    if len(streams) != 1 or len(frames) != count:
        raise RuntimeError('Unexpected tracks or frames')
    video = streams[0]
    fps = Fraction(settings['fps'])
    period = 1 / fps
    timebase = Fraction(video['time_base'])
    if timebase <= 0 or timebase > period:
        raise RuntimeError('Invalid video timebase')
    # ffprobe prints decimal seconds to microsecond precision. Require cadence
    # within two microseconds or half a tick, capped at 1/1000 of one frame.
    tolerance = max(Fraction(2, 1000000), min(timebase / 2, period / 1000))
    if (video.get('codec_type') != 'video' or video.get('codec_name') != 'h264'
            or video.get('pix_fmt') != 'yuv420p' or video.get('width') != settings['width']
            or video.get('height') != settings['height'] or int(video.get('nb_read_frames', -1)) != count
            or Fraction(video['r_frame_rate']) != fps or Fraction(video['avg_frame_rate']) != fps
            or abs(Fraction(video['start_time'])) > tolerance
            or abs(Fraction(video['duration']) - count * period) > tolerance):
        raise RuntimeError('Video declaration mismatch')
    for index, frame in enumerate(frames):
        if frame.get('media_type') != 'video':
            raise RuntimeError('Unexpected frame type')
        expected = index * period
        if abs(Fraction(frame['best_effort_timestamp_time']) - expected) > tolerance:
            raise RuntimeError('Variable presentation cadence')
        if 'pts_time' in frame and abs(Fraction(frame['pts_time']) - expected) > tolerance:
            raise RuntimeError('Unexpected presentation timestamp')
        durations = [frame[key] for key in ('duration_time', 'pkt_duration_time') if key in frame]
        if not durations or any(abs(Fraction(value) - period) > tolerance for value in durations):
            raise RuntimeError('Variable frame duration')

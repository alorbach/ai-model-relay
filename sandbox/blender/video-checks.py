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


def expected_count(settings):
    count = (settings['frame_end'] - settings['frame_start']) // settings['frame_step'] + 1
    if not 1 <= count <= 3600:
        raise RuntimeError('Frame count limit')
    return count


def stream_parameters(streams, settings):
    count = expected_count(settings)
    if len(streams) != 1:
        raise RuntimeError('Unexpected tracks or frames')
    video = streams[0]
    fps = Fraction(settings['fps'])
    period = 1 / fps
    timebase = Fraction(video['time_base'])
    if timebase <= 0 or timebase > period:
        raise RuntimeError('Invalid video timebase')
    tolerance = max(Fraction(2, 1000000), timebase / 2)
    if (video.get('codec_type') != 'video' or video.get('codec_name') != 'h264'
            or video.get('pix_fmt') != 'yuv420p' or video.get('width') != settings['width']
            or video.get('height') != settings['height'] or int(video.get('nb_read_frames', -1)) != count
            or Fraction(video['r_frame_rate']) != fps or Fraction(video['avg_frame_rate']) != fps
            or abs(Fraction(video['start_time'])) > tolerance
            or abs(Fraction(video['duration']) - count * period) > tolerance):
        raise RuntimeError('Video declaration mismatch')
    return period, timebase, tolerance


def verify_frame(frame, index, parameters, exact=False):
    period, timebase, tolerance = parameters
    if frame.get('media_type') != 'video':
        raise RuntimeError('Unexpected frame type')
    expected = index * period
    if abs(Fraction(frame['best_effort_timestamp_time']) - expected) > tolerance:
        raise RuntimeError('Variable presentation cadence')
    if 'pts_time' in frame and abs(Fraction(frame['pts_time']) - expected) > tolerance:
        raise RuntimeError('Unexpected presentation timestamp')
    if exact:
        # Integer ticks avoid ffprobe decimal rounding masking variable cadence.
        for key in ('pts', 'best_effort_timestamp'):
            if abs(int(frame[key]) * timebase - expected) > timebase / 2:
                raise RuntimeError('Unexpected presentation tick')
    durations = [frame[key] for key in ('duration_time', 'pkt_duration_time') if key in frame and frame[key] != 'N/A']
    # Rounded constant-rate timestamp boundaries differ by floor/ceil(period
    # in ticks). B-frame packet durations may be associated with another
    # presentation index, so accept those two integral lengths, not +/- a tick
    # around the period (which would allow zero/two ticks for a one-tick frame).
    ticks = period / timebase
    lower = ticks.numerator // ticks.denominator
    upper = -(-ticks.numerator // ticks.denominator)
    allowed_ticks = {value for value in (lower, upper) if value > 0}
    for key in ('duration', 'pkt_duration'):
        if frame.get(key, 'N/A') != 'N/A' and int(frame[key]) not in allowed_ticks:
            raise RuntimeError('Variable frame duration')
    if not durations or any(not any(abs(Fraction(value) - tick * timebase) <= Fraction(2, 1000000)
                                   for tick in allowed_ticks) for value in durations):
        raise RuntimeError('Variable frame duration')


def verify_metadata(probe, settings):
    parameters = stream_parameters(probe.get('streams', []), settings)
    frames = probe.get('frames', [])
    if len(frames) != expected_count(settings):
        raise RuntimeError('Unexpected tracks or frames')
    for index, frame in enumerate(frames):
        verify_frame(frame, index, parameters)


def verify_frame_probe(command, settings, streams, timeout=120, line_limit=4096):
    """Decode one bounded compact ffprobe record at a time, never a frame array."""
    parameters = stream_parameters(streams, settings)
    count = expected_count(settings)
    process = subprocess.Popen(command, stdout=subprocess.PIPE)
    timer = threading.Timer(timeout, process.kill)
    timer.daemon = True
    timer.start()
    index = 0
    records = 0
    previous_dts = None
    first_dts = None
    try:
        while True:
            line = process.stdout.readline(line_limit + 1)
            if not line:
                break
            if len(line) > line_limit or not line.endswith(b'\n'):
                raise RuntimeError('Probe line limit')
            records += 1
            if records > count * 2 + 16:
                raise RuntimeError('Probe record limit')
            # Some ffprobe versions emit a blank line after side-data records.
            if not line.strip():
                continue
            if index >= count:
                raise RuntimeError('Unexpected tracks or frames')
            fields = line.decode('ascii').strip().rstrip('|').split('|')
            frame = {}
            for field in fields:
                key, value = field.split('=', 1)
                if key in frame:
                    raise RuntimeError('Duplicate probe field')
                frame[key] = value
            verify_frame(frame, index, parameters, exact=True)
            # DTS belongs to decoding rather than presentation. Its origin may
            # differ from PTS with reordered H.264 B frames. Check its cadence
            # relative to prior available DTS, never equate DTS with PTS. The
            # decoder may omit DTS for delayed final frames.
            if frame.get('pkt_dts', 'N/A') != 'N/A':
                dts = int(frame['pkt_dts']) * parameters[1]
                if previous_dts is not None:
                    _, previous_time = previous_dts
                    first_index, first_time = first_dts
                    if dts <= previous_time or abs(dts - first_time - (index - first_index) * parameters[0]) > parameters[1]:
                        raise RuntimeError('Variable decoding cadence')
                else:
                    first_dts = (index, dts)
                previous_dts = (index, dts)
            index += 1
        if process.wait() != 0:
            raise RuntimeError('Probe failed or timed out')
        if index != count:
            raise RuntimeError('Unexpected tracks or frames')
    finally:
        timer.cancel()
        process.stdout.close()
        if process.poll() is None:
            process.kill()
        process.wait()

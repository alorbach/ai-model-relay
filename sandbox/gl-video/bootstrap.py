"""One job per container. Stdout carries only the validated artifact."""

import json
import math
import os
import re
import shutil
import signal
import stat
import struct
import subprocess
import sys
import threading
import time
import zipfile
from collections import deque
from fractions import Fraction
from pathlib import Path


PROJECT_UID = 10001
VERIFY_UID = 10002
JOB = Path('/job')
OUTPUT = Path('/output')
BLOCK_SIZE = 1024 * 1024
MAX_HEADER = 256 * 1024
MAX_INPUT = 256 * 1024 * 1024
MAX_WGL_INPUT = 512 * 1024 * 1024
MAX_EXPANDED = 1024 * 1024 * 1024
MAX_OUTPUT = 20 * 1024**3
MAX_ENTRIES = 4096
WGL_PLAN_MAX_DURATION = 600
WGL_PLAN_SAMPLE_RATE = 48000
MAX_FRAGMENT_SHADER = 128 * 1024
SEGMENT = re.compile(r'segment[0-9A-Za-z._-]{0,80}\.mp4')
PROGRESS = re.compile(rb'PROGRESS ([0-9]{1,9})/([0-9]{1,9})')
PROJECT_BENCHMARK = re.compile(rb'BENCHMARK ([ -~]{1,256})')
D3D12_RENDERER = re.compile(r'D3D12 \(NVIDIA [^()\r\n]+\)')
INVALID_SHADER_BYTE = re.compile(rb'[^\x09\x0a\x0d\x20-\x7e]')


class WorkerError(Exception):
    pass


def archive_parts(name):
    parts = name.removesuffix('/').split('/')
    if (len(name.encode('utf-8')) > 512 or not name.isprintable()
            or '\\' in name or ':' in name or any(part in ('', '.', '..') for part in parts)):
        raise WorkerError('unsafe project path')
    return parts


def read_settings(source, prepare_wgl=False):
    header = source.read(8)
    if len(header) != 8:
        raise WorkerError('missing job header')
    size, = struct.unpack('>Q', header)
    if not 0 < size <= MAX_HEADER:
        raise WorkerError('job header exceeds size limit')
    data = source.read(size)
    if len(data) != size:
        raise WorkerError('incomplete job header')
    settings = json.loads(data)
    if not isinstance(settings, dict):
        raise WorkerError('invalid job settings')
    settings.setdefault('params', {})
    settings.setdefault('timeout_sec', 3600)
    settings.setdefault('output_format', 'mp4')
    for key, low, high in [('width', 2, 3840), ('height', 2, 2160), ('fps', 1, 60), ('timeout_sec', 1, 7200)]:
        value = settings.get(key)
        if type(value) is not int or not low <= value <= high:
            raise WorkerError(f'invalid {key}')
    duration = settings.get('duration_sec')
    if type(duration) not in (int, float) or not 0 < duration <= 7200:
        raise WorkerError('invalid duration_sec')
    if settings['width'] % 2 or settings['height'] % 2:
        raise WorkerError('video dimensions must be even')
    if settings['output_format'] not in ('mp4', 'segments_zip') or not isinstance(settings['params'], dict):
        raise WorkerError('invalid output format or params')
    entrypoint = settings.get('entrypoint')
    if not isinstance(entrypoint, str) or not entrypoint.endswith('.py'):
        raise WorkerError('entrypoint must be a relative .py file')
    archive_parts(entrypoint)
    if 'plan_version' in settings:
        if not prepare_wgl:
            raise WorkerError('plan_version requires WGL preparation')
        version = settings['plan_version']
        if type(version) is not int or version not in (1, 2):
            raise WorkerError('invalid plan_version')
    if prepare_wgl:
        settings.setdefault('plan_version', 1)
    if 'post_fragment_shader' in settings:
        if not prepare_wgl or settings.get('plan_version') != 2 or 'fragment_shader' not in settings:
            raise WorkerError('post_fragment_shader requires WGL plan_version 2 and fragment_shader')
    for key in ('fragment_shader', 'post_fragment_shader'):
        if key not in settings:
            continue
        if not prepare_wgl:
            raise WorkerError(f'{key} requires WGL preparation')
        shader = settings[key]
        if not isinstance(shader, str) or not shader.endswith(('.frag', '.glsl')):
            raise WorkerError(f'{key} must be a relative .frag or .glsl file')
        archive_parts(shader)
    return settings


def receive_archive(source, path, limit=MAX_INPUT):
    size = 0
    with path.open('xb') as archive:
        while chunk := source.read(BLOCK_SIZE):
            size += len(chunk)
            if size > limit:
                raise WorkerError('project archive exceeds size limit')
            archive.write(chunk)
    if not size:
        raise WorkerError('missing project archive')


def extract_project(archive, root, entrypoint):
    root.mkdir(mode=0o700)
    with zipfile.ZipFile(archive) as project:
        entries = project.infolist()
        if not 0 < len(entries) <= MAX_ENTRIES:
            raise WorkerError('project archive exceeds entry limit')
        paths = set()
        expanded = 0
        for item in entries:
            parts = archive_parts(item.orig_filename)
            name = '/'.join(parts).casefold()
            kind = stat.S_IFMT(item.external_attr >> 16)
            expected_kind = stat.S_IFDIR if item.is_dir() else stat.S_IFREG
            if (kind not in (0, expected_kind) or item.flag_bits & 1
                    or item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                    or (item.is_dir() and item.file_size)):
                raise WorkerError('unsupported project archive entry')
            if name in paths:
                raise WorkerError('duplicate project path')
            paths.add(name)
            expanded += item.file_size
            if expanded > MAX_EXPANDED:
                raise WorkerError('expanded project exceeds size limit')

        for item in entries:
            target = root.joinpath(*archive_parts(item.orig_filename))
            if item.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            written = 0
            with project.open(item) as source, target.open('xb') as output:
                while chunk := source.read(BLOCK_SIZE):
                    written += len(chunk)
                    if written > item.file_size:
                        raise WorkerError('invalid expanded project size')
                    output.write(chunk)
            if written != item.file_size:
                raise WorkerError('incomplete project entry')
            target.chmod(0o444)

    script = root.joinpath(*archive_parts(entrypoint))
    if not script.is_file():
        raise WorkerError('project entrypoint missing')
    for path, _, _ in os.walk(root, topdown=False):
        os.chmod(path, 0o555)
    return script


def read_fragment_shader(root, name):
    path = root.joinpath(*archive_parts(name))
    try:
        info = path.lstat()
    except (FileNotFoundError, NotADirectoryError):
        raise WorkerError('project fragment_shader missing') from None
    if not stat.S_ISREG(info.st_mode):
        raise WorkerError('project fragment_shader must be a regular file')
    with path.open('rb') as source:
        shader = source.read(MAX_FRAGMENT_SHADER + 1)
    if not 0 < len(shader) <= MAX_FRAGMENT_SHADER:
        raise WorkerError(f'project fragment_shader must contain 1 to {MAX_FRAGMENT_SHADER} bytes')
    if INVALID_SHADER_BYTE.search(shader):
        raise WorkerError('project fragment_shader contains invalid ASCII bytes')
    return shader


def renderer_is_nvidia(renderer, vendor):
    return (0 < len(renderer) <= 256 and renderer.isascii() and renderer.isprintable()
            and ((vendor == 'NVIDIA Corporation' and renderer.startswith('NVIDIA '))
                 or D3D12_RENDERER.fullmatch(renderer) is not None))


def probe_gpu():
    import moderngl

    try:
        context = moderngl.create_standalone_context(require=330, backend='egl')
    except Exception as error:
        raise WorkerError(f'EGL context creation failed: {log_text(str(error))}') from None
    try:
        renderer = context.info.get('GL_RENDERER', '')
        vendor = context.info.get('GL_VENDOR', '')
        profile = context.info.get('GL_CONTEXT_PROFILE_MASK', 0)
        if context.version_code < 330 or not profile & 1 or not renderer_is_nvidia(renderer, vendor):
            raise WorkerError(f'NVIDIA EGL OpenGL 3.3 core required, renderer={log_text(renderer)}, '
                              f'version={context.version_code}, profile={profile}')
        print(renderer, flush=True)
    finally:
        context.release()


def worker_options(settings, prepare_wgl=False):
    env = {
        'PATH': '/usr/local/bin:/usr/bin:/bin',
        'HOME': '/tmp',
        'XDG_CACHE_HOME': '/tmp/gl-video-cache',
        'LANG': 'C.UTF-8',
        'PYTHONNOUSERSITE': '1',
    }
    if prepare_wgl:
        env['RELAY_GL_VIDEO_MODE'] = 'wgl-plan'
        env['RELAY_GL_VIDEO_PLAN_VERSION'] = str(settings.get('plan_version', 1))
    else:
        env['NVIDIA_DRIVER_CAPABILITIES'] = 'graphics,video,compute,utility'
        env['LD_LIBRARY_PATH'] = '/usr/local/nvidia/lib:/usr/local/nvidia/lib64:/usr/lib/wsl/lib'
    for key in ('OPENBLAS_NUM_THREADS', 'OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'NUMBA_NUM_THREADS'):
        env[key] = '4'
    for key in ('width', 'height', 'fps', 'duration_sec', 'output_format'):
        env[f'RELAY_GL_VIDEO_{key.upper()}'] = str(settings[key])
    return dict(user=PROJECT_UID, group=PROJECT_UID, extra_groups=(), umask=0o022,
                stdin=subprocess.DEVNULL, env=env)


def remaining(deadline, ceiling=None):
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise WorkerError('worker timed out')
    return min(seconds, ceiling) if ceiling is not None else seconds


def stop_descendants():
    # Container PID 1 adopts orphans. Signal the private PID namespace so
    # descendants that started their own session cannot retain the output.
    if os.getpid() != 1:
        raise WorkerError('refusing to signal outside the private PID namespace')
    deadline = time.monotonic() + 5
    while True:
        try:
            os.kill(-1, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            return
        if time.monotonic() >= deadline:
            raise WorkerError('project processes still active')
        time.sleep(0.01)


def log_text(text):
    return ''.join(char if char.isprintable() else ' ' for char in text.strip()[:1024])


def report_project_log(stream):
    logs = deque(maxlen=200)
    benchmark = None
    last_progress = -1
    total = None
    last_update = 0.0
    continued = False
    while line := stream.readline(4096):
        whole_line = not continued and line.endswith(b'\n')
        message = line.rstrip(b'\r\n')
        match = PROGRESS.fullmatch(message) if whole_line else None
        continued = not line.endswith(b'\n')
        if match:
            current, count = map(int, match.groups())
            now = time.monotonic()
            if last_progress < current <= count and count > 0 and total in (None, count):
                if current == count or now - last_update >= 0.1:
                    print(f'PROGRESS {current}/{count}', file=sys.stderr, flush=True)
                    last_progress, total, last_update = current, count, now
            continue
        match = PROJECT_BENCHMARK.fullmatch(message) if whole_line else None
        if match:
            benchmark = match[1].decode('ascii')
        logs.append(log_text(message.decode('utf-8', 'replace')))
    for line in logs:
        print(f'LOG {line}', file=sys.stderr)
    if benchmark:
        print(f'PROJECT_BENCHMARK {benchmark}', file=sys.stderr)
    sys.stderr.flush()


def run_project(script, options, deadline, output_path):
    process = subprocess.Popen([
        sys.executable, '-B', '-u', str(script), '--out', str(output_path),
        '--params', str(JOB / 'params.json'),
    ], cwd=JOB / 'src', stdout=subprocess.PIPE, stderr=subprocess.STDOUT, **options)
    with process.stdout as stream:
        logger = threading.Thread(target=report_project_log, args=(stream,), daemon=True)
        logger.start()
        try:
            code = process.wait(timeout=remaining(deadline))
        finally:
            stop_descendants()
            logger.join(timeout=5)
        if code:
            raise WorkerError(f'project exited with code {code}')


def regular_output(path):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_mode & 0o022
            or not 0 < info.st_size <= MAX_OUTPUT):
        raise WorkerError('invalid output file')
    return info.st_size


def wgl_plan_layout(settings):
    duration = settings['duration_sec']
    if settings['output_format'] != 'mp4' or duration > WGL_PLAN_MAX_DURATION:
        raise WorkerError('WGL requires mp4 output and a duration of at most 600 seconds')
    frames = math.floor(duration * settings['fps'] + 0.5)
    if frames < 1:
        raise WorkerError('WGL requires at least one video frame')
    if settings.get('plan_version', 1) == 2:
        return frames, None
    samples = math.floor(duration * WGL_PLAN_SAMPLE_RATE + 0.5)
    return frames, 4 * frames + 4 * settings['width'] * settings['height'] + 2 * samples


def stream_wgl_plan(path, layout, stdout, shader=None):
    frames, size = layout
    if regular_output(path) != size:
        raise WorkerError('invalid WGL plan size')
    with path.open('rb') as source:
        bass = source.read(4 * frames)
        if len(bass) != 4 * frames or any(not 0 <= value <= 1 for value, in struct.iter_unpack('<f', bass)):
            raise WorkerError('invalid WGL bass envelope')
        stdout.write(bass)
        shutil.copyfileobj(source, stdout, BLOCK_SIZE)
    append_wgl_shader(stdout, shader)


def stream_wgl_plan_v2(path, frames, duration, stdout, shader=None, post_shader=None):
    if post_shader is not None and shader is None:
        raise WorkerError('post_fragment_shader requires fragment_shader')
    size = regular_output(path)
    with path.open('rb') as source:
        header = source.read(12)
        if len(header) != 12:
            raise WorkerError('invalid WGL plan header')
        magic, rate, count = struct.unpack('<4sII', header)
        if magic != b'GLV2' or rate not in (44100, WGL_PLAN_SAMPLE_RATE) or not 1 <= count <= 8:
            raise WorkerError('invalid WGL plan header')

        descriptors = source.read(12 * count)
        if len(descriptors) != 12 * count:
            raise WorkerError('invalid WGL texture descriptors')
        texture_bytes = 0
        for width, height, flags in struct.iter_unpack('<III', descriptors):
            if not (1 <= width <= 8192 and 1 <= height <= 8192 and flags <= 15):
                raise WorkerError('invalid WGL texture descriptor')
            texture_bytes += 4 * width * height

        samples = math.floor(duration * rate + 0.5)
        if size != len(header) + len(descriptors) + 4 * frames * 17 + texture_bytes + 4 * samples:
            raise WorkerError('invalid WGL plan size')
        bass = source.read(4 * frames)
        if len(bass) != 4 * frames or any(not 0 <= value <= 1 for value, in struct.iter_unpack('<f', bass)):
            raise WorkerError('invalid WGL bass envelope')
        data = source.read(4 * frames * 16)
        if len(data) != 4 * frames * 16 or any(not math.isfinite(value) for value, in struct.iter_unpack('<f', data)):
            raise WorkerError('invalid WGL frame data')

        source.seek(0)
        shutil.copyfileobj(source, stdout, BLOCK_SIZE)
    append_wgl_shader(stdout, shader)
    append_wgl_shader(stdout, post_shader)


def append_wgl_shader(stdout, shader):
    if shader is not None:
        stdout.write(struct.pack('<I', len(shader)))
        stdout.write(shader)
    stdout.flush()


def output_files(output, output_format):
    if output_format == 'mp4':
        path = output / 'video.mp4'
        return [(path, regular_output(path))]
    files = []
    total = 0
    for path in output.iterdir():
        if SEGMENT.fullmatch(path.name):
            size = regular_output(path)
            files.append((path, size))
            total += size
            if total > MAX_OUTPUT or len(files) > MAX_ENTRIES:
                raise WorkerError('segment output exceeds size or entry limit')
    if not files:
        raise WorkerError('no segment*.mp4 output files')
    return sorted(files)


def verify_video(path, settings, options, deadline):
    process = subprocess.run([
        '/usr/bin/ffprobe', '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov',
        '-select_streams', 'v:0', '-show_entries',
        'stream=codec_name,width,height,avg_frame_rate,duration', '-of', 'json', str(path),
    ], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=remaining(deadline, 30), **options)
    if process.returncode:
        raise WorkerError('FFprobe rejected video output')
    streams = json.loads(process.stdout).get('streams', [])
    if len(streams) != 1:
        raise WorkerError('missing video stream')
    stream, = streams
    if (stream.get('codec_name') not in ('h264', 'hevc')
            or stream.get('width') != settings['width'] or stream.get('height') != settings['height']
            or Fraction(stream.get('avg_frame_rate', '0')) != settings['fps']):
        raise WorkerError('video codec, dimensions or frame rate mismatch')
    duration = float(stream.get('duration', 0))
    if not math.isfinite(duration) or duration <= 0:
        raise WorkerError('invalid video duration')
    return duration


class BoundedOutput:
    def __init__(self, stream, limit):
        self.stream = stream
        self.remaining = limit

    def write(self, data):
        if len(data) > self.remaining:
            raise WorkerError('artifact exceeds output size limit')
        written = self.stream.write(data)
        self.remaining -= written
        return written

    def flush(self):
        self.stream.flush()


def stream_output(files, output_format, stdout):
    bounded = BoundedOutput(stdout, MAX_OUTPUT)
    if output_format == 'mp4':
        with files[0][0].open('rb') as source:
            shutil.copyfileobj(source, bounded, BLOCK_SIZE)
    else:
        # An unseekable destination uses ZIP data descriptors. Members are
        # already compressed, and ZIP64 supports large members and archives.
        with zipfile.ZipFile(bounded, 'w', compression=zipfile.ZIP_STORED) as archive:
            for path, size in files:
                member = zipfile.ZipInfo(path.name)
                member.file_size = size
                with path.open('rb') as source, archive.open(member, 'w') as destination:
                    shutil.copyfileobj(source, destination, BLOCK_SIZE)
    bounded.flush()


def assert_isolation():
    if os.getpid() != 1 or os.geteuid() != 0 or not os.statvfs('/').f_flag & os.ST_RDONLY:
        raise WorkerError('worker requires a read-only container and private PID namespace')
    for path in (Path('/tmp'), OUTPUT):
        status = path.stat()
        if not path.is_mount() or status.st_uid != 0 or stat.S_IMODE(status.st_mode) != 0o1777:
            raise WorkerError('worker requires root-owned sticky tmpfs mounts')


def report_gpu(options, deadline):
    probe = subprocess.run([sys.executable, '-I', '-u', __file__, '--probe-gpu'], cwd='/',
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           timeout=remaining(deadline, 30), **options)
    if probe.returncode:
        reason = log_text(probe.stderr.decode('utf-8', 'replace').removeprefix('ERROR '))
        raise WorkerError(reason or 'NVIDIA EGL OpenGL 3.3 core probe failed')
    renderer = probe.stdout.decode('ascii').strip()
    if not renderer_is_nvidia(renderer, 'NVIDIA Corporation'):
        raise WorkerError('unexpected EGL probe result')
    print(f'GPU_RENDERER {renderer}', file=sys.stderr, flush=True)


class MuxInput:
    """Keep the faststart video on fd 0 for FFmpeg, without buffered read-ahead."""
    @staticmethod
    def read(size):
        data = bytearray()
        while len(data) < size:
            block = os.read(0, size - len(data))
            if not block:
                raise WorkerError('truncated audio-copy input')
            data.extend(block)
        return data


def check_copy_audio(path, demuxer, options, deadline, duration=None):
    probe = subprocess.run([
        '/usr/bin/ffprobe', '-v', 'error', '-protocol_whitelist', 'file', '-f', demuxer,
        '-select_streams', 'a:0', '-show_entries',
        'stream=codec_name,profile,sample_rate,channels,start_time,duration', '-of', 'json', str(path),
    ], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=remaining(deadline, 30), **options)
    streams = [] if probe.returncode else json.loads(probe.stdout).get('streams', [])
    if len(streams) != 1:
        raise WorkerError('audio_copy requires a readable audio track')
    stream, = streams
    codec = stream.get('codec_name')
    if (codec not in ('aac', 'opus') or (codec == 'aac' and stream.get('profile') != 'LC')
            or stream.get('sample_rate') != '48000' or stream.get('channels') != 2):
        raise WorkerError('audio_copy requires stereo AAC-LC or Opus at 48000 Hz')
    if duration is not None:
        if (not abs(float(stream.get('start_time', -1))) < 0.001
                or not abs(float(stream.get('duration', -1)) - duration) <= 0.025):
            raise WorkerError('audio_copy source must match the video duration and start at zero')
    return codec


def mux_audio():
    assert_isolation()
    os.umask(0o077)
    source = MuxInput()
    settings = read_settings(source, prepare_wgl=True)
    deadline = time.monotonic() + settings['timeout_sec']
    wgl_plan_layout(settings)
    name = settings['params'].get('audio_file')
    if settings.get('audio_copy') is not True or settings['plan_version'] != 2 or not isinstance(name, str):
        raise WorkerError('audio_copy requires plan_version 2 and params.audio_file')
    parts = archive_parts(name)
    demuxer = {'.mp4': 'mov', '.m4a': 'mov', '.aac': 'aac', '.ogg': 'ogg',
               '.opus': 'ogg'}.get(Path(name).suffix.lower())
    if not demuxer:
        raise WorkerError('unsupported audio_copy container')
    size, = struct.unpack('<Q', source.read(8))
    if not 0 < size <= MAX_WGL_INPUT:
        raise WorkerError('invalid audio_copy archive size')
    JOB.resolve(strict=False).mkdir(mode=0o700)
    archive = JOB / 'project.zip'
    with archive.open('xb') as target:
        while size:
            chunk = source.read(min(size, BLOCK_SIZE))
            target.write(chunk)
            size -= len(chunk)
    project = JOB / 'src'
    extract_project(archive, project, settings['entrypoint'])
    archive.unlink()
    JOB.chmod(0o555)
    audio = project.joinpath(*parts)
    if not audio.is_file():
        raise WorkerError('audio_copy source missing')
    options = worker_options(settings, True)
    verifier = options | {'user': VERIFY_UID, 'group': VERIFY_UID}
    codec = check_copy_audio(audio, demuxer, verifier, deadline)
    result = OUTPUT / 'video.mp4'
    # Only the relay-generated faststart video uses stdin. No project code runs here.
    mux = subprocess.run([
        '/usr/bin/ffmpeg', '-v', 'error', '-nostdin', '-n',
        '-protocol_whitelist', 'pipe', '-f', 'mov', '-i', 'pipe:0',
        '-protocol_whitelist', 'file', '-f', demuxer, '-i', str(audio),
        '-map', '0:v:0', '-map', '1:a:0', '-map_metadata', '-1', '-map_chapters', '-1',
        '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', str(result),
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        timeout=remaining(deadline, settings['timeout_sec']), **(options | {'stdin': None}))
    if mux.returncode:
        raise WorkerError('audio_copy mux failed')
    files = output_files(OUTPUT, 'mp4')
    duration = verify_video(result, settings, verifier, deadline)
    if (abs(duration - settings['duration_sec']) > 1 / settings['fps']
            or check_copy_audio(result, 'mov', verifier, deadline, duration) != codec):
        raise WorkerError('audio_copy output mismatch')
    stream_output(files, 'mp4', sys.stdout.buffer)


def main(prepare_wgl=False):
    assert_isolation()
    os.umask(0o077)
    source = sys.stdin.buffer
    settings = read_settings(source, prepare_wgl)
    started = time.monotonic()
    deadline = started + settings['timeout_sec']
    layout = wgl_plan_layout(settings) if prepare_wgl else None
    options = worker_options(settings, prepare_wgl)
    JOB.resolve(strict=False).mkdir(mode=0o700)
    archive = JOB / 'project.zip'
    receive_archive(source, archive, MAX_WGL_INPUT if prepare_wgl else MAX_INPUT)
    if not prepare_wgl:
        report_gpu(options, deadline)

    project = JOB / 'src'
    script = extract_project(archive, project, settings['entrypoint'])
    archive.unlink()
    shader = read_fragment_shader(project, settings['fragment_shader']) if 'fragment_shader' in settings else None
    post_shader = (read_fragment_shader(project, settings['post_fragment_shader'])
                   if 'post_fragment_shader' in settings else None)
    params = JOB / 'params.json'
    params.write_text(json.dumps(settings['params'], allow_nan=False, ensure_ascii=True), encoding='utf-8')
    params.chmod(0o444)
    JOB.chmod(0o555)

    output_path = OUTPUT / ('plan.bin' if prepare_wgl else 'video.mp4')
    render_started = time.monotonic()
    run_project(script, options, deadline, output_path)
    render_ms = round((time.monotonic() - render_started) * 1000)
    OUTPUT.chmod(0o555)
    if prepare_wgl:
        if settings['plan_version'] == 2:
            stream_wgl_plan_v2(output_path, layout[0], settings['duration_sec'], sys.stdout.buffer, shader, post_shader)
        else:
            stream_wgl_plan(output_path, layout, sys.stdout.buffer, shader)
        total_ms = round((time.monotonic() - started) * 1000)
        print(f'BENCHMARK prepare_ms={render_ms} total_ms={total_ms}', file=sys.stderr, flush=True)
        return

    files = output_files(OUTPUT, settings['output_format'])
    verifier = options | {'user': VERIFY_UID, 'group': VERIFY_UID}
    try:
        duration = sum(verify_video(path, settings, verifier, deadline) for path, _ in files)
    finally:
        stop_descendants()
    if abs(duration - settings['duration_sec']) > max(0.25, 2 / settings['fps']):
        raise WorkerError('video duration mismatch')
    stream_output(files, settings['output_format'], sys.stdout.buffer)
    total_ms = round((time.monotonic() - started) * 1000)
    print(f'BENCHMARK render_ms={render_ms} total_ms={total_ms}', file=sys.stderr, flush=True)


if __name__ == '__main__':
    try:
        if sys.argv[1:] == ['--probe-gpu'] and os.geteuid() == PROJECT_UID:
            probe_gpu()
        elif sys.argv[1:] == ['--mux-audio']:
            mux_audio()
        else:
            main(prepare_wgl=sys.argv[1:] == ['--prepare-wgl'])
    except WorkerError as error:
        print(f'ERROR {error}', file=sys.stderr, flush=True)
        sys.exit(1)
    except subprocess.TimeoutExpired:
        print('ERROR worker timed out', file=sys.stderr, flush=True)
        sys.exit(1)
    except (OSError, ValueError, ArithmeticError, zipfile.BadZipFile, RecursionError):
        print('ERROR invalid job input or output', file=sys.stderr, flush=True)
        sys.exit(1)

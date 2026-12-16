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
MAX_EXPANDED = 1024 * 1024 * 1024
MAX_OUTPUT = 20 * 1024**3
MAX_ENTRIES = 4096
WGL_PLAN_MAX_DURATION = 600
WGL_PLAN_SAMPLE_RATE = 48000
MAX_FRAGMENT_SHADER = 65536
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
    if 'fragment_shader' in settings:
        if not prepare_wgl:
            raise WorkerError('fragment_shader requires WGL preparation')
        shader = settings['fragment_shader']
        if not isinstance(shader, str) or not shader.endswith(('.frag', '.glsl')):
            raise WorkerError('fragment_shader must be a relative .frag or .glsl file')
        archive_parts(shader)
    return settings


def receive_archive(source, path):
    size = 0
    with path.open('xb') as archive:
        while chunk := source.read(BLOCK_SIZE):
            size += len(chunk)
            if size > MAX_INPUT:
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
        raise WorkerError('project fragment_shader must contain 1 to 65536 bytes')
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
    receive_archive(source, archive)
    if not prepare_wgl:
        report_gpu(options, deadline)

    project = JOB / 'src'
    script = extract_project(archive, project, settings['entrypoint'])
    archive.unlink()
    shader = read_fragment_shader(project, settings['fragment_shader']) if 'fragment_shader' in settings else None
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

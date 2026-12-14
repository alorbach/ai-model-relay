# Operator-opted-in scene execution, exclusively inside the Docker sandbox.
# stdout carries one opaque ZIP/MP4 download; all Blender/log output goes stderr.
import os, sys, json, shutil, subprocess, zipfile, stat
import time
import bpy
sys.path.insert(0, '/opt/relay')
from project_archive import extract_project, verify_project_references

wire = os.fdopen(3, 'wb', buffering=0)


def report_progress(event):
    # Keep telemetry on stderr and start on a fresh line even amid Blender logs.
    try:
        os.write(2, ('\nrelay-blender-render-v1 ' + event + '\n').encode('ascii'))
    except OSError:
        pass


settings = json.loads(os.environ['RELAY_STREAM_SETTINGS'])
backend = settings.get('backend', 'cuda')
if backend not in ('cuda', 'optix'):
    raise RuntimeError('Unsupported Cycles backend')
device_type = backend.upper()
length = int.from_bytes(sys.stdin.buffer.read(8), 'big')
if not 1 <= length <= int(os.environ.get('RELAY_MAX_INPUT_BYTES', str(256 * 1024 * 1024))):
    raise RuntimeError('Input limit')
filename = {'blend': '/tmp/scene.blend', 'python': '/tmp/scene.py', 'project_zip': '/tmp/project.zip'}[settings['input_type']]
with open(filename, 'xb') as target:
    remaining = length
    while remaining:
        block = sys.stdin.buffer.read(min(65536, remaining))
        if not block:
            raise RuntimeError('Truncated input')
        target.write(block)
        remaining -= len(block)
if settings['input_type'] == 'project_zip':
    filename = extract_project(filename, '/tmp/project', settings['project_file'], int(os.environ['RELAY_MAX_INPUT_BYTES']))
    bpy.ops.wm.open_mainfile(filepath=filename, load_ui=False, use_scripts=False)
    verify_project_references(bpy, '/tmp/project')
elif settings['input_type'] == 'blend':
    bpy.ops.wm.open_mainfile(filepath=filename, load_ui=False, use_scripts=False)
else:
    with open(filename, 'rb') as source:
        exec(compile(source.read(), '<operator-scene>', 'exec'), {'__name__': '__main__'})
prefs = bpy.context.preferences.addons['cycles'].preferences
prefs.compute_device_type = device_type
prefs.get_devices()
if prefs.compute_device_type != device_type or not any(device.type == device_type for device in prefs.devices):
    raise RuntimeError(f'{device_type} required; fallback disabled')
for device in prefs.devices:
    device.use = device.type == device_type
scene = bpy.context.scene
scene.render.threads_mode = 'FIXED'
scene.render.threads = int(os.environ.get('RELAY_CPU_THREADS', '2'))
scene.render.engine = 'CYCLES'
scene.cycles.device = 'GPU'
scene.cycles.samples = settings['samples']
scene.cycles.use_denoising = False
scene.render.resolution_x = settings['width']
scene.render.resolution_y = settings['height']
scene.render.resolution_percentage = 100
scene.render.fps = settings['fps']
scene.render.fps_base = 1
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_mode = 'RGB'
scene.render.image_settings.color_depth = '8'
scene.render.use_file_extension = True
scene.render.use_compositing = False
scene.render.use_sequencer = False
if backend == 'optix':
    report_progress('backend optix')
format = settings['output_format']
archive = zipfile.ZipFile(wire, 'w', compression=zipfile.ZIP_STORED, allowZip64=True) if format != 'mp4' else None
encoder = None
if format != 'png_zip':
    encoder = subprocess.Popen(['/usr/bin/ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-f', 'image2pipe', '-vcodec', 'png', '-framerate', str(settings['fps']), '-i', 'pipe:0',
        '-an', '-c:v', 'libx264', '-threads', os.environ.get('RELAY_CPU_THREADS', '2'), '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
        '-fs', str(512 * 1024 * 1024), '/output/animation.mp4'], stdin=subprocess.PIPE, stdout=sys.stderr)
count = 0
for frame in range(settings['frame_start'], settings['frame_end'] + 1, settings['frame_step']):
    if count:
        # Cooperative GPU relief only between completed frames.
        time.sleep(int(os.environ.get('RELAY_GPU_FRAME_PAUSE_MS', '100')) / 1000)
    count += 1
    scene.frame_set(frame)
    png = '/output/frame.png'
    scene.render.filepath = png
    if count == 1:
        report_progress('start')
    started_ns = time.perf_counter_ns()
    if count == 1:
        render_start_ns = started_ns
    bpy.ops.render.render(write_still=True)
    finished_ns = time.perf_counter_ns()
    info = os.lstat(png)
    if not stat.S_ISREG(info.st_mode) or not 1 <= info.st_size <= 32 * 1024 * 1024:
        raise RuntimeError('Frame limit')
    elapsed_ms = (finished_ns - render_start_ns) // 1_000_000
    render_ms = (finished_ns - started_ns) // 1_000_000
    report_progress(f'frame {count} {elapsed_ms} {render_ms}')
    # Fixed archive names only. No host filesystem extraction, no user names.
    if archive:
        with open(png, 'rb') as source, archive.open('frame-%06d.png' % count, 'w', force_zip64=True) as target:
            shutil.copyfileobj(source, target, 65536)
    if encoder:
        with open(png, 'rb') as source:
            shutil.copyfileobj(source, encoder.stdin, 65536)
    os.unlink(png)
if encoder:
    encoder.stdin.close()
    if encoder.wait() != 0:
        raise RuntimeError('Video encoding failed')
    # ffmpeg -fs may finish successfully early; verify exact frame count.
    probe = subprocess.check_output(['/usr/bin/ffprobe', '-v', 'error', '-count_frames', '-select_streams', 'v:0',
        '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', '/output/animation.mp4'], timeout=60)
    if int(probe.strip()) != count:
        raise RuntimeError('Video frame count mismatch')
    with open('/output/animation.mp4', 'rb') as source:
        if archive:
            with archive.open('animation.mp4', 'w', force_zip64=True) as target:
                shutil.copyfileobj(source, target, 65536)
        else:
            shutil.copyfileobj(source, wire, 65536)
if archive:
    archive.close()
wire.flush()

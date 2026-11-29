# Trusted bootstrap. The user scene script executes only inside the container.
import time
import bpy, base64, json, os, sys
frames = int(os.environ['RELAY_FRAMES'])
size = int(os.environ['RELAY_SIZE'])
samples = int(os.environ['RELAY_SAMPLES'])
if not (1 <= frames <= 3 and 64 <= size <= 512 and 1 <= samples <= 32):
    raise RuntimeError('Invalid operator bounds')
def read_exact(size):
    parts = bytearray()
    while len(parts) < size:
        part = sys.stdin.buffer.read(size - len(parts))
        if not part:
            raise RuntimeError('Truncated scene frame')
        parts.extend(part)
    return bytes(parts)
length = int.from_bytes(read_exact(4), 'big')
if not 1 <= length <= 256 * 1024:
    raise RuntimeError('Scene length invalid')
source = read_exact(length).decode('utf-8', errors='strict')
exec(compile(source, '<untrusted-scene>', 'exec'), {'__name__': '__main__'})
prefs = bpy.context.preferences.addons['cycles'].preferences
prefs.compute_device_type = 'CUDA'
prefs.get_devices()
if not any(device.type == 'CUDA' for device in prefs.devices):
    raise RuntimeError('CUDA required; CPU fallback disabled')
for device in prefs.devices:
    device.use = device.type == 'CUDA'
scene = bpy.context.scene
scene.render.engine = 'CYCLES'
scene.cycles.device = 'GPU'
scene.cycles.samples = samples
scene.cycles.use_denoising = False
scene.render.resolution_x = size
scene.render.resolution_y = size
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = 'PNG'
for index in range(1, frames + 1):
    if index > 1:
        time.sleep(int(os.environ.get('RELAY_GPU_FRAME_PAUSE_MS', '100')) / 1000)
    scene.frame_set(index)
    filename = '/output/frame-%03d.png' % index
    scene.render.filepath = filename
    bpy.ops.render.render(write_still=True)
    # Host never traverses a container-created filesystem entry. Only bounded
    # stdout bytes are returned; arbitrary Python may forge its own outputs.
    with open(filename, 'rb') as image:
        data = image.read(2 * 1024 * 1024 + 1)
    if len(data) > 2 * 1024 * 1024:
        raise RuntimeError('Frame limit exceeded')
    print('RELAY_FRAME:' + json.dumps({'index': index, 'data': base64.b64encode(data).decode('ascii')}, separators=(',', ':')), flush=True)

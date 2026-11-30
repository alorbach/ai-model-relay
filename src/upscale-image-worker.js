'use strict';

// Trusted, fixed Python source. Requests are framed on stdin; never interpolated
// into this source or Docker's argv. Executed only in the pinned offline image.
module.exports = String.raw`
import contextlib
from datetime import datetime, timezone
import hashlib
import io
import json
import os
import resource
import struct
import sys
import warnings

INPUT_MAX = 64 * 1024 ** 2
OUTPUT_MAX = 256 * 1024 ** 2
PIXELS_MAX = 64 * 1024 ** 2
MODELS = {2: 'model-relay:local-upscale:realesrgan-x2plus',
          4: 'model-relay:local-upscale:realesrgan-x4plus'}
PROFILES = json.loads('${JSON.stringify(require('./upscale-image-models').PROFILES)}')


def require(value):
    if not value:
        raise ValueError('image_upscale_rejected')


def exact(count):
    result = bytearray()
    while len(result) < count:
        block = sys.stdin.buffer.read(min(65536, count - len(result)))
        require(block)
        result.extend(block)
    return bytes(result)


def integer(value):
    return type(value) is int and 0 < value <= 16384


def main():
    require(sys.platform == 'linux' and os.getuid() == 10001)
    require(os.environ.get('RELAY_UPSCALE_PROTOTYPE') == 'offline-container-experiment')
    resource.setrlimit(resource.RLIMIT_FSIZE, (OUTPUT_MAX, OUTPUT_MAX))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    header_size = struct.unpack('>I', exact(4))[0]
    require(0 < header_size <= 8192)
    job = json.loads(exact(header_size))
    require(type(job) is dict and set(job) == {'model', 'scale', 'source_mime_type', 'source_bytes',
        'crop_pixels', 'target_print', 'output_print', 'output_policy'})
    scale = job['scale']
    profile = PROFILES.get(job['model'])
    require(profile and profile['checksum'] and type(scale) is int and scale == profile['scale'])
    require(job['output_policy'] == 'retain_native_x' + str(scale))
    size = job['source_bytes']
    require(type(size) is int and 0 < size <= INPUT_MAX)
    crop, target, output = job['crop_pixels'], job['target_print'], job['output_print']
    require(all(type(item) is dict for item in (crop, target, output)))
    require(set(crop) == {'left', 'top', 'right', 'bottom', 'width', 'height'})
    require(set(target) == {'width', 'height'} and set(output) == {'width', 'height'})
    require(all(type(value) is int and 0 <= value <= 8192 for value in crop.values()))
    require(crop['right'] > crop['left'] and crop['bottom'] > crop['top'])
    require(crop['width'] == crop['right'] - crop['left'] and crop['height'] == crop['bottom'] - crop['top'])
    require(all(integer(value) for item in (target, output) for value in item.values()))
    width, height = output['width'], output['height']
    require(width == crop['width'] * scale and height == crop['height'] * scale)
    require(width >= target['width'] and height >= target['height'] and width * height <= PIXELS_MAX)
    raw = exact(size)
    require(sys.stdin.buffer.read(1) == b'')
    from PIL import Image
    Image.MAX_IMAGE_PIXELS = 24 * 1024 ** 2
    warnings.simplefilter('error', Image.DecompressionBombWarning)
    with Image.open(io.BytesIO(raw)) as probe:
        require({'PNG': 'image/png', 'JPEG': 'image/jpeg', 'WEBP': 'image/webp'}.get(probe.format) == job['source_mime_type'])
        require(probe.width <= 8192 and probe.height <= 8192 and probe.width * probe.height <= 24 * 1024 ** 2)
        require(getattr(probe, 'n_frames', 1) == 1)
        require(crop['right'] <= probe.width and crop['bottom'] <= probe.height)
        probe.verify()
    with Image.open(io.BytesIO(raw)) as image:
        image.load()
        # Match the existing host contract: raw coordinates and RGB conversion;
        # no EXIF transpose, downsampling, retained alpha or inherited metadata.
        selected = image.crop((crop['left'], crop['top'], crop['right'], crop['bottom'])).convert('RGB')
    del raw
    import numpy as np
    sys.path.insert(0, '/opt/relay')
    import torch
    started = datetime.now(timezone.utc).isoformat()
    # RealESRGANer's tile progress belongs on stderr, never binary stdout.
    with contextlib.redirect_stdout(sys.stderr):
        if profile['engine'] == 'realesrgan':
            from experiment import runner_for
            runner = runner_for(scale)
            result, _ = runner.enhance(np.asarray(selected)[:, :, ::-1].copy(), outscale=scale)
            result = result[:, :, ::-1]
        else:
            import importlib.util
            spec = importlib.util.spec_from_file_location('image_model_runner', '/opt/relay/image-model-runner.py')
            adapter = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(adapter)
            result = adapter.enhance(selected, profile, scale)
    require(result.dtype == np.uint8 and result.shape == (height, width, 3))
    final = Image.fromarray(result, 'RGB')
    encoded = io.BytesIO()
    final.save(encoded, 'PNG', optimize=True)
    data = encoded.getvalue()
    require(0 < len(data) <= OUTPUT_MAX)
    # Full decoder integrity check remains inside the sandbox.
    Image.MAX_IMAGE_PIXELS = PIXELS_MAX
    with Image.open(io.BytesIO(data)) as checked:
        require(checked.format == 'PNG' and checked.size == (width, height) and checked.mode == 'RGB')
        checked.verify()
    with Image.open(io.BytesIO(data)) as checked:
        checked.load()
    import upscale
    metadata = {'success': True, 'output': {'width': width, 'height': height,
        'mime_type': 'image/png', 'byte_size': len(data), 'checksum': hashlib.sha256(data).hexdigest()},
        'provenance': {'model_id': profile['id'], 'model_version': 'pinned-offline-image',
            'weight_checksum': profile['checksum'], 'native_scale': scale,
            'model_class': profile['model_class'], 'cuda_device': torch.cuda.get_device_name(0),
            'precision': 'fp16', 'tile': 128, 'downsampler': 'none',
            'processing_started_at': started, 'processing_finished_at': datetime.now(timezone.utc).isoformat()}}
    header = json.dumps(metadata, separators=(',', ':')).encode('utf8')
    require(len(header) <= 8192)
    sys.stdout.buffer.write(struct.pack('>I', len(header)) + header + data)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # No image bytes, metadata, paths or user-controlled errors in diagnostics.
        sys.stderr.write(json.dumps({'state': 'failed_closed', 'error_class': type(error).__name__}) + '\n')
        sys.exit(1)
`;

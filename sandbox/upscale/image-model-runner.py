"""Offline image adapters. Imported only by a fixed worker inside its container.

This module never accepts paths/checkpoints from a request and never downloads.
The image provisioning lock supplies source and checkpoint integrity.
"""
from pathlib import Path
import hashlib
import sys


def load_network(profile, scale):
    import torch
    root = Path('/opt/relay/image-models')
    weight = root / profile['weight']
    if not weight.is_file() or weight.stat().st_size > 256 * 1024 ** 2:
        raise ValueError('weight_missing')
    digest = hashlib.sha256()
    with weight.open('rb') as source:
        for block in iter(lambda: source.read(65536), b''):
            digest.update(block)
    if digest.hexdigest() != profile['checksum']:
        raise ValueError('weight_checksum')
    sys.path.insert(0, str(root))
    engine = profile['engine']
    if engine == 'swinir':
        from swinir import SwinIR
        network = SwinIR(upscale=scale, in_chans=3, img_size=64, window_size=8,
            img_range=1., depths=[6] * 6, embed_dim=180, num_heads=[6] * 6,
            mlp_ratio=2, upsampler='pixelshuffle', resi_connection='1conv')
    elif engine == 'hat-s':
        from hat import HAT
        network = HAT(upscale=scale, in_chans=3, img_size=64, window_size=16,
            compress_ratio=24, squeeze_factor=24, conv_scale=0.01, overlap_ratio=0.5,
            img_range=1., depths=[6] * 6, embed_dim=144, num_heads=[6] * 6,
            mlp_ratio=2, upsampler='pixelshuffle', resi_connection='1conv')
    elif engine == 'drct':
        from drct import DRCT
        network = DRCT(upscale=scale, in_chans=3, img_size=64, window_size=16,
            compress_ratio=3, squeeze_factor=30, conv_scale=0.01, overlap_ratio=0.5,
            img_range=1., depths=[6] * 6, embed_dim=180, num_heads=[6] * 6,
            mlp_ratio=2, upsampler='pixelshuffle', resi_connection='1conv')
    elif engine == 'apisr':
        from apisr import RRDBNet
        network = RRDBNet(num_in_ch=3, num_out_ch=3, scale=scale, num_feat=64,
            num_block=6, num_grow_ch=32)
    else:
        raise ValueError('unsupported_engine')
    # No unsafe pickle compatibility fallback, even for operator checkpoints.
    state = torch.load(str(weight), map_location='cpu', weights_only=True)
    if isinstance(state, dict):
        state = state.get('params_ema') or state.get('params') or state.get('state_dict') or state.get('model_state_dict') or state
    if not isinstance(state, dict):
        raise ValueError('checkpoint_contract')
    # APISR's pinned official loader also strips torch.compile's prefix.
    state = {key.removeprefix('_orig_mod.').removeprefix('module.'): value for key, value in state.items()}
    network.load_state_dict(state, strict=True)
    return network


def enhance(image, profile, scale):
    import numpy as np
    import torch
    import torch.nn.functional as functional
    if not torch.cuda.is_available():
        raise ValueError('cuda_required')
    torch.set_num_threads(2)
    network = load_network(profile, scale).to('cuda:0').eval()
    if not all(parameter.is_cuda for parameter in network.parameters()):
        raise ValueError('cuda_required')
    source = np.asarray(image.convert('RGB')).copy()
    height, width = source.shape[:2]
    # Only a padded tile lives on the GPU; output accumulation stays in RAM.
    output = np.empty((height * scale, width * scale, 3), dtype=np.uint8)
    tile, overlap, window = 128, 16, 16
    with torch.inference_mode(), torch.autocast(device_type='cuda', dtype=torch.float16):
        for top in range(0, height, tile):
            for left in range(0, width, tile):
                bottom, right = min(top + tile, height), min(left + tile, width)
                y0, x0 = max(0, top - overlap), max(0, left - overlap)
                y1, x1 = min(height, bottom + overlap), min(width, right + overlap)
                tensor = torch.from_numpy(source[y0:y1, x0:x1].copy()).permute(2, 0, 1).unsqueeze(0).float().div_(255).to('cuda:0')
                ph, pw = tensor.shape[-2:]
                tensor = functional.pad(tensor, (0, (-pw) % window, 0, (-ph) % window), mode='replicate')
                generated = network(tensor)
                if generated.shape != (1, 3, tensor.shape[-2] * scale, tensor.shape[-1] * scale) or not torch.isfinite(generated).all():
                    raise ValueError('model_output_contract')
                patch = generated[0, :, (top-y0)*scale:(bottom-y0)*scale, (left-x0)*scale:(right-x0)*scale]
                output[top*scale:bottom*scale, left*scale:right*scale] = patch.clamp(0, 1).permute(1, 2, 0).mul(255).round().byte().cpu().numpy()
    return output

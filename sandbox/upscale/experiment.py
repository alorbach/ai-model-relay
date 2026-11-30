"""Separate, offline-only CUDA experiment; no Relay runtime imports this file."""
import json
import os
from pathlib import Path
import resource
import sys
import tempfile

import upscale


class CudaRequiredError(RuntimeError):
    """Only the CUDA availability gate raises this error."""


def runner_for(scale):
    import cv2
    import torch
    cv2.setNumThreads(1)
    if not torch.cuda.is_available():
        raise CudaRequiredError('cuda_required')
    torch.set_num_threads(2)
    sys.path.insert(0, '/opt/relay/vendor')
    from rrdbnet_arch import RRDBNet
    from real_runner import RealESRGANer
    name, expected = upscale.WEIGHTS[scale]
    weight = Path('/opt/relay/models') / name
    upscale.require(weight.is_file() and weight.stat().st_size <= 70 * 1024 ** 2)
    upscale.require(upscale.weight_digest(weight) == expected)
    model = RRDBNet(num_in_ch=3, num_out_ch=3, num_feat=64, num_block=23, num_grow_ch=32, scale=scale)
    runner = RealESRGANer(scale=scale, model_path=str(weight), model=model, tile=128,
                         tile_pad=10, pre_pad=0, half=True, device=torch.device('cuda:0'))
    upscale.require(next(runner.model.parameters()).is_cuda)
    return runner


def preflight():
    upscale.require(sys.platform == 'linux' and os.getuid() == 10001)
    upscale.require(os.environ.get('RELAY_UPSCALE_PROTOTYPE') == 'offline-container-experiment')
    resource.setrlimit(resource.RLIMIT_FSIZE, (upscale.OUTPUT_MAX, upscale.OUTPUT_MAX))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))


def main():
    preflight()
    upscale.require(sys.argv[1:] in (['2'], ['4']))
    scale = int(sys.argv[1])
    import av
    runner = runner_for(scale)
    with tempfile.TemporaryDirectory(prefix='upscale-', dir='/tmp') as directory:
        source, target = Path(directory) / 'source.mkv', Path(directory) / 'result.mkv'
        with source.open('wb') as output:
            upscale.copy_input(sys.stdin.buffer, output)
        upscale.transcode(source, target, scale, runner.enhance, av)
        with target.open('rb') as output:
            for block in iter(lambda: output.read(65536), b''):
                sys.stdout.buffer.write(block)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # Test image only: retain the failure class without dumping media/paths.
        code = 'cuda_required' if isinstance(error, CudaRequiredError) else 'upscale_failed'
        sys.stderr.write(json.dumps({'state': 'failed_closed', 'error_class': type(error).__name__,
                                     'code': code}) + '\n')
        sys.exit(1)

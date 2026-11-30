"""Build-time acquisition only; every artifact must match the checked-in lock."""
import ast
import hashlib
import json
from pathlib import Path
import urllib.request

ROOT = Path('/opt/provision')
plan = json.loads((ROOT / 'experiment-artifacts.json').read_text())


def fetch(item, destination):
    destination.parent.mkdir(parents=True, exist_ok=True)
    digest, count = hashlib.sha256(), 0
    with urllib.request.urlopen(item['url'], timeout=120) as response, destination.open('wb') as output:
        while block := response.read(1024 * 1024):
            count += len(block)
            if count > item['bytes']:
                raise ValueError('artifact oversized')
            digest.update(block)
            output.write(block)
    if count != item['bytes'] or digest.hexdigest() != item['sha256']:
        raise ValueError('artifact checksum/length mismatch')
    print('verified', destination.name, flush=True)


for item in plan['wheels']:
    fetch(item, ROOT / 'wheels' / item['filename'])
(ROOT / 'requirements.lock').write_text(''.join(
    f"{item['name']}=={item['version']} --hash=sha256:{item['sha256']}\n" for item in plan['wheels']))
for item in plan['sources']:
    fetch(item, ROOT / 'sources' / item['name'])
for item in plan['models']:
    fetch(item, Path('/opt/relay/models') / item['name'])

# Keep the official inference architecture and helper implementation. Extracting
# only these helpers avoids importing BasicSR training, torchvision and DCN.
vendor = Path('/opt/relay/vendor')
vendor.mkdir(parents=True, exist_ok=True)
original = (ROOT / 'sources/arch_util.py').read_text()
tree = ast.parse(original)
helpers = ['import torch', 'from torch import nn', 'from torch.nn import init',
           'from torch.nn.modules.batchnorm import _BatchNorm']
for node in tree.body:
    if isinstance(node, ast.FunctionDef) and node.name in {'default_init_weights', 'make_layer', 'pixel_unshuffle'}:
        helpers.append(ast.unparse(node))
if len(helpers) != 7:
    raise ValueError('unexpected BasicSR source')
(vendor / 'arch_util.py').write_text('\n\n'.join(helpers) + '\n')
architecture = (ROOT / 'sources/rrdbnet_arch.py').read_text()
architecture = architecture.replace('from basicsr.utils.registry import ARCH_REGISTRY\n', '')
architecture = architecture.replace('@ARCH_REGISTRY.register()\n', '')
architecture = architecture.replace('from .arch_util import', 'from arch_util import')
(vendor / 'rrdbnet_arch.py').write_text(architecture)

# Use the exact pinned official RealESRGANer class, with two audited changes:
# checkpoint unpickling uses weights_only, and any URL path is rejected.
original = (ROOT / 'sources/utils.py').read_text()
tree = ast.parse(original)
runner = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == 'RealESRGANer')
runner = ast.unparse(runner)
needle = 'torch.load(model_path, map_location=torch.device(\'cpu\'))'
if runner.count(needle) != 1:
    raise ValueError('unexpected RealESRGAN checkpoint loader')
runner = runner.replace(needle, "torch.load(model_path, map_location=torch.device('cpu'), weights_only=True)")
header = '''import cv2
import math
import numpy as np
import os
import sys
import torch
from torch.nn import functional as F
ROOT_DIR = '/opt/relay'
def load_file_from_url(*args, **kwargs):
    raise ValueError('runtime downloads forbidden')
def print(*args, **kwargs):
    __import__('builtins').print(*args, **dict(kwargs, file=sys.stderr))
'''
(vendor / 'real_runner.py').write_text(header + '\n' + runner + '\n')

"""Build-time only. All artifacts are bounded and pinned before installation."""
import hashlib
import json
from pathlib import Path
import urllib.request

root = Path('/opt/relay/image-models')
root.mkdir(parents=True, exist_ok=True)
plan = json.loads(Path('/opt/provision/image-model-artifacts.json').read_text())
for group in ('sources', 'models', 'wheels'):
    for item in plan[group]:
        destination = root / item['name']
        digest, size = hashlib.sha256(), 0
        with urllib.request.urlopen(item['url'], timeout=120) as response, destination.open('wb') as output:
            while block := response.read(65536):
                size += len(block)
                if size > item['bytes']:
                    raise ValueError('artifact_oversized')
                digest.update(block)
                output.write(block)
        if size != item['bytes'] or digest.hexdigest() != item['sha256']:
            raise ValueError('artifact_integrity_failed')
        print('verified', item['name'], flush=True)

# Remove registry/training imports. Preserve every official inference class.
for filename in ('swinir.py', 'hat.py', 'drct.py'):
    file = root / filename
    source = file.read_text()
    if filename == 'swinir.py':
        old = 'from timm.models.layers import DropPath, to_2tuple, trunc_normal_'
        if source.count(old) != 1:
            raise ValueError('architecture_source_changed')
        source = source.replace(old, 'from image_layers import DropPath, to_2tuple, trunc_normal_')
    else:
        for old, new in (
            ('from basicsr.utils.registry import ARCH_REGISTRY', ''),
            ('@ARCH_REGISTRY.register()', ''),
            ('from basicsr.archs.arch_util import to_2tuple, trunc_normal_', 'from image_layers import to_2tuple, trunc_normal_'),
        ):
            if source.count(old) != 1:
                raise ValueError('architecture_source_changed')
            source = source.replace(old, new)
    file.write_text(source)

"""Load the selected Qwen model offline without running inference or CUDA."""
from contextlib import redirect_stdout
from glob import glob
import importlib.metadata
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import sys
import wave


def local_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def verify():
    assert not glob('/dev/nvidia*') and os.environ.get('NVIDIA_VISIBLE_DEVICES') == 'void'
    assert os.getuid() == 10001 and os.environ.get('HF_HUB_OFFLINE') == '1'
    root = Path('/opt/provision/qwen')
    assets = local_module('verify_assets', root / 'verify-assets.py')
    locked = assets.read_lock(root, 'model')
    file_modes = set()
    for role in ('asr', 'aligner'):
        directory = Path('/opt/models') / role
        manifest = locked[role]['files']
        assets.verify_inventory(directory, manifest)
        model_directory = directory.stat()
        assert stat.S_IMODE(model_directory.st_mode) == 0o555 and model_directory.st_uid == 0
        for entry in manifest:
            model_file = (directory / entry['file']).stat()
            mode = stat.S_IMODE(model_file.st_mode)
            assert mode in (0o444, 0o555) and model_file.st_uid == 0
            file_modes.add(f'{mode:04o}')
    assert assets.sha256_file(Path('/opt/models/Apache-2.0.txt')) == locked['license'][0]['sha256']
    relay = Path('/opt/relay')
    for entry in assets.read_lock(root, 'worker')['files']:
        assert assets.sha256_file(relay / entry['file']) == entry['sha256']
    versions = {'torch': '2.5.1', 'numpy': '1.26.4', 'qwen-asr': '0.0.6', 'transformers': '4.57.6'}
    for name, version in versions.items():
        assert importlib.metadata.version(name).split('+')[0] == version

    worker = local_module('legacy_asr', relay / 'legacy_asr.py')
    payload = json.dumps({'language': 'en', 'reference_text': 'test'}).encode()
    settings = worker.read_settings(io.BytesIO(len(payload).to_bytes(4, 'big') + payload))
    assert settings == {'language': 'en', 'reference_text': 'test'}
    audio = io.BytesIO()
    with wave.open(audio, 'wb') as stereo:
        stereo.setparams((2, 2, 44100, 0, 'NONE', 'not compressed'))
        stereo.writeframes(b'\x00' * 44100 * 2 * 2)
    assert worker.decode_audio(io.BytesIO(audio.getvalue())) == 1

    import torch
    from qwen_asr import Qwen3ASRModel, Qwen3ForcedAligner
    assert torch.version.cuda == '12.4'
    provider = json.loads((relay / 'model.json').read_text())['provider']
    options = {'dtype': torch.bfloat16, 'device_map': 'cpu', 'local_files_only': True}
    if provider == 'qwen-asr':
        model = Qwen3ASRModel.from_pretrained('/opt/models/asr', forced_aligner='/opt/models/aligner',
                                               forced_aligner_kwargs=options, **options)
        models = [model.model, model.forced_aligner.model]
        identity = locked['asr']
    elif provider == 'qwen-aligner':
        models = [Qwen3ForcedAligner.from_pretrained('/opt/models/aligner', **options).model]
        identity = locked['aligner']
    else:
        raise ValueError('Unexpected provider')
    for model in models:
        parameter = next(model.parameters())
        assert parameter.device.type == 'cpu' and parameter.dtype == torch.bfloat16
    return {'provider': provider, 'device': 'cpu', 'dtype': 'bfloat16', 'cpu_model_loaded': True,
            'repository': identity['repo'], 'revision': identity['revision'],
            'model_lock_sha256': assets.sha256_file(root / 'model.lock.json'),
            'model_file_modes': sorted(file_modes), 'model_owner_uid': 0, 'model_directory_mode': '0555',
            'model_directory_owner_uid': 0, 'runtime_uid': os.getuid(),
            'model_sha256_verified': True, 'worker_sha256_verified': True, 'gpu_devices_present': False,
            'ffmpeg_decode_verified': True, 'stream_settings_verified': True, 'gpu_tested': False,
            'inference_tested': False, 'runtime_evidence_granted': False, 'runtime_versions': versions,
            'models_loaded': len(models)}


with redirect_stdout(sys.stderr):
    result = verify()
print(json.dumps(result))

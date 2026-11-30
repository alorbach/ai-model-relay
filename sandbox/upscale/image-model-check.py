"""CPU-only checkpoint/architecture check; never calls CUDA or inference."""
import gc
import importlib.util
import json
from pathlib import Path
import torch

torch.set_num_threads(2)
spec = importlib.util.spec_from_file_location('image_model_runner', '/opt/relay/image-model-runner.py')
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)
plan = json.loads(Path('/opt/provision/image-model-artifacts.json').read_text())
evidence = []
for item in plan['models']:
    profile = item['profile']
    try:
        network = runner.load_network(profile, profile['scale'])
        if any(parameter.is_cuda for parameter in network.parameters()):
            raise ValueError('unexpected_cuda')
        del network
        result = {'model': profile['id'], 'cpu_checkpoint_compatible': True}
    except Exception as error:
        result = {'model': profile['id'], 'cpu_checkpoint_compatible': False,
                  'error_class': type(error).__name__}
    evidence.append(result)
    print(json.dumps(result), flush=True)
    gc.collect()
Path('/opt/provision/image-model-cpu-evidence.json').write_text(json.dumps(evidence, indent=2))

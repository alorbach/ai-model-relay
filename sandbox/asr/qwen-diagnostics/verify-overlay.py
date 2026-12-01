"""CPU smoke checks prepended to the pinned Qwen provisioning verifier."""
import hashlib
import json
import subprocess
from glob import glob
from pathlib import Path
from stat import S_IMODE

assert not glob('/dev/nvidia*') and not Path('/dev/dxg').exists() and not glob('/dev/dri/renderD*')
overlay_installer = Path('/opt/provision/instrument-qwen-diagnostics.py')
assert hashlib.sha256(overlay_installer.read_bytes()).hexdigest() == overlay_installer_sha256
parent_worker_lock = Path('/opt/provision/qwen/worker.lock.json')
assert hashlib.sha256(parent_worker_lock.read_bytes()).hexdigest() == parent_worker_lock_sha256

for name, expected in overlay_worker_sha256.items():
    worker = Path('/opt/relay') / name
    attributes = worker.stat()
    assert worker.is_file() and not worker.is_symlink()
    assert (attributes.st_uid, attributes.st_gid, S_IMODE(attributes.st_mode)) == (0, 0, 0o444)
    source = worker.read_bytes()
    assert hashlib.sha256(source).hexdigest() == expected
    compile(source, str(worker), 'exec')

# Invalid synthetic media must exit before the worker imports or probes CUDA.
settings = json.dumps({'language': 'en', 'reference_text': ''}).encode()
failing_input = len(settings).to_bytes(4, 'big') + settings + b'not audio'
rejected = subprocess.run(['/usr/bin/python3', '-B', '/opt/relay/legacy_asr.py'], input=failing_input,
                          capture_output=True, timeout=30)
assert rejected.returncode == 20 and not rejected.stdout and rejected.stderr == b'ASR sandbox failed\n'

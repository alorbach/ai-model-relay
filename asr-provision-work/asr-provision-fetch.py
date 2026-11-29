"""One-off image build inputs. Only public official PyPI/Hugging Face sources."""
import email
import hashlib
import json
import pathlib
import subprocess
import sys
import urllib.request
import zipfile

ROOT = pathlib.Path('/opt/provision')
ROOT.mkdir(parents=True, exist_ok=True)
WHEELS = ROOT / 'wheels'
WHEELS.mkdir(exist_ok=True)
subprocess.run([sys.executable, '-m', 'pip', 'download', '--disable-pip-version-check',
                '--index-url', 'https://pypi.org/simple', '--only-binary=:all:',
                '--dest', str(WHEELS), '--require-hashes',
                '-r', '/opt/provision/asr-provision-input.lock'], check=True)
records, lock = [], []
for wheel in sorted(WHEELS.glob('*.whl')):
    with zipfile.ZipFile(wheel) as archive:
        metadata = email.message_from_bytes(archive.read(next(n for n in archive.namelist() if n.endswith('.dist-info/METADATA'))))
    name, version = metadata['Name'], metadata['Version']
    source = f'https://pypi.org/pypi/{name}/{version}/json'
    with urllib.request.urlopen(source, timeout=60) as response:
        release = json.load(response)
    entry = next(item for item in release['urls'] if item['filename'] == wheel.name)
    digest = hashlib.sha256(wheel.read_bytes()).hexdigest()
    if entry['digests']['sha256'] != digest or not entry['url'].startswith('https://files.pythonhosted.org/'):
        raise RuntimeError('Unverified wheel source or hash')
    records.append({'name': name, 'version': version, 'filename': wheel.name,
                    'sha256': digest, 'source': source, 'url': entry['url'],
                    'license': metadata['License'],
                    'license_expression': metadata['License-Expression'],
                    'license_classifiers': [v for v in metadata.get_all('Classifier', []) if v.startswith('License ::')]})
    lock.append(f'{name}=={version} --hash=sha256:{digest}')
(ROOT / 'asr-provision-wheels.json').write_text(json.dumps(records, indent=2))
(ROOT / 'asr-provision-requirements.lock').write_text('\n'.join(lock) + '\n')
revision = 'd90ca5fe260221311c53c58e660288d3deb8d356'
with urllib.request.urlopen(f'https://huggingface.co/api/models/Systran/faster-whisper-tiny/revision/{revision}?blobs=true', timeout=60) as response:
    snapshot = json.load(response)
if snapshot['sha'] != revision or snapshot['cardData']['license'] != 'mit':
    raise RuntimeError('Unverified model revision or license')
model = pathlib.Path('/opt/models/whisper')
model.mkdir(parents=True, exist_ok=True)
model_records = []
for item in snapshot['siblings']:
    name = item['rfilename']
    if name not in {'README.md', 'config.json', 'model.bin', 'tokenizer.json', 'vocabulary.txt'}:
        continue
    source = f'https://huggingface.co/Systran/faster-whisper-tiny/resolve/{revision}/{name}'
    target = model / name
    with urllib.request.urlopen(source, timeout=120) as response, target.open('wb') as output:
        while block := response.read(1024 * 1024):
            output.write(block)
    data = target.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    if len(data) != item['size']:
        raise RuntimeError('Model size mismatch')
    if 'lfs' in item:
        if digest != item['lfs']['sha256']:
            raise RuntimeError('Model hash mismatch')
    elif hashlib.sha1(f'blob {len(data)}\0'.encode() + data).hexdigest() != item['blobId']:
        raise RuntimeError('Model Git blob mismatch')
    model_records.append({'file': name, 'size': len(data), 'sha256': digest, 'git_blob': item['blobId'], 'source': source})
(ROOT / 'asr-provision-model.json').write_text(json.dumps({'repository': snapshot['id'], 'revision': revision, 'license': 'MIT', 'files': model_records}, indent=2))

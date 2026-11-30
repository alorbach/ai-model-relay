"""Offline-only npm lifecycle harness; all input/output remains untrusted."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, '/opt/relay')
from installed_project import MAX_WIRE, extract_installed, export_project


def settings_for(value):
    if (not isinstance(value, dict) or set(value) != {'contract', 'input_sha256', 'input_size_bytes'}
            or value['contract'] != 'npm-rebuild-offline-v1'
            or not isinstance(value['input_sha256'], str) or len(value['input_sha256']) != 64
            or any(c not in '0123456789abcdef' for c in value['input_sha256'])
            or type(value['input_size_bytes']) is not int or not 32 <= value['input_size_bytes'] <= MAX_WIRE):
        raise ValueError('lifecycle-settings-invalid')
    return value


def receive_input(source, target, settings):
    digest = hashlib.sha256()
    remaining = settings['input_size_bytes']
    with Path(target).open('xb') as output:
        while remaining:
            chunk = source.read(min(65536, remaining))
            if not chunk:
                raise ValueError('lifecycle-input-truncated')
            output.write(chunk)
            digest.update(chunk)
            remaining -= len(chunk)
        if source.read(1):
            raise ValueError('lifecycle-input-trailer')
    if digest.hexdigest() != settings['input_sha256']:
        raise ValueError('lifecycle-input-hash')


def validate_project(root):
    root = Path(root)
    if not stat.S_ISDIR(root.lstat().st_mode):
        raise ValueError('lifecycle-project-root-invalid')
    package = json.loads((root / 'package.json').read_text())
    if not isinstance(package, dict) or any(key in package for key in ('workspaces', 'overrides')):
        raise ValueError('lifecycle-project-unsupported')
    if not stat.S_ISDIR((root / 'node_modules').lstat().st_mode):
        raise ValueError('lifecycle-installed-tree-required')
    for directory, dirs, files in os.walk(root, followlinks=False):
        for name in files:
            if name.casefold() in ('.npmrc', 'npm-shrinkwrap.json'):
                raise ValueError('lifecycle-project-config-unsupported')


def quiesce_namespace(deadline_seconds=2):
    """PID1-only cleanup of descendants before exporting a stable tree.

    Process group killing alone misses setsid/double-fork descendants. /proc is
    the container's private PID namespace, verified by the host runner config.
    Failure to prove quiescence prevents export; daemon removal remains final.
    """
    if os.getpid() != 1:
        raise ValueError('lifecycle-private-pid1-required')
    deadline = time.monotonic() + deadline_seconds
    while time.monotonic() < deadline:
        pids = [int(name) for name in os.listdir('/proc') if name.isdigit() and int(name) != 1]
        if len(pids) > 256:
            raise ValueError('lifecycle-process-limit')
        for pid in pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        while True:
            try:
                found, _ = os.waitpid(-1, os.WNOHANG)
                if not found:
                    break
            except ChildProcessError:
                break
        if not [name for name in os.listdir('/proc') if name.isdigit() and int(name) != 1]:
            return
        time.sleep(0.02)
    raise ValueError('lifecycle-descendants-unconfirmed')


def main():
    os.umask(0o077)
    settings = settings_for(json.loads(os.environ['RELAY_LIFECYCLE_SETTINGS']))
    receive_input(sys.stdin.buffer, '/tmp/installed.transfer', settings)
    with Path('/tmp/installed.transfer').open('rb') as source:
        extract_installed(source, '/tmp/project')
    Path('/tmp/installed.transfer').unlink()
    validate_project('/tmp/project')
    Path('/tmp/home').mkdir()
    # No image/host npm settings, proxy, NODE_OPTIONS, tokens or registry socket
    # enter the subprocess. npm scripts still may mutate all private job files.
    try:
        result = subprocess.run(['/usr/local/bin/node', '/opt/relay/lifecycle/lifecycle.cjs'],
                                cwd='/tmp/project', timeout=490,
                                env={'PATH': '/usr/local/bin:/usr/bin:/bin',
                                     'RELAY_LIFECYCLE_SETTINGS': json.dumps(settings)},
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    finally:
        quiesce_namespace()
    if result.returncode:
        raise ValueError('lifecycle-rebuild-failed')
    # A fresh downstream receiver must validate all records. Scripts may forge
    # stdout using /proc despite their own stdio redirection; no output is trusted
    # as a security attestation or published directly.
    if not stat.S_ISDIR(Path('/tmp/project').lstat().st_mode):
        raise ValueError('lifecycle-project-root-invalid')
    with tempfile.TemporaryFile(dir='/tmp') as transfer:
        export_project('/tmp/project', transfer)
        transfer.seek(0)
        shutil.copyfileobj(transfer, sys.stdout.buffer, length=65536)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('offline-lifecycle-bootstrap-failed', file=sys.stderr)
        sys.exit(1)

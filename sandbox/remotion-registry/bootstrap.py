"""Experimental installer entrypoint; bounded handoff, never host extraction."""
import os
from pathlib import Path
import subprocess
import sys
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, '/opt/relay/sandbox/remotion')
from project_zip import extract_project
from installed_project import export_project
from registry_bridge import start_bridge


def reject_shrinkwrap(archive):
    # Inspect central-directory original names before extraction or any npm
    # process. extract_project separately rejects malformed names, separators,
    # NULs, traversal, collisions and links. No shrinkwrap at any depth is
    # accepted; npm must consume only the validated and rebased package-lock.
    with zipfile.ZipFile(archive) as zipped:
        entries = zipped.infolist()
        if not entries or len(entries) > 2048:
            raise ValueError('registry-project-entry-limit')
        for entry in entries:
            parts = entry.orig_filename.replace(chr(92), '/').split('/')
            if any(part.casefold() == 'npm-shrinkwrap.json' for part in parts):
                raise ValueError('registry-shrinkwrap-unsupported')


def main():
    os.umask(0o077)
    archive = Path('/tmp/project.zip')
    size = 0
    with archive.open('xb') as output:
        while chunk := sys.stdin.buffer.read(65536):
            size += len(chunk)
            if size > 64 * 1024 * 1024:
                raise ValueError('registry-input-limit')
            output.write(chunk)
    reject_shrinkwrap(archive)
    extract_project(archive, '/tmp/project')
    bridge = start_bridge() if os.environ.get('RELAY_REGISTRY_TRANSPORT') == 'unix' else None
    try:
        subprocess.run(['/usr/local/bin/node', '/opt/relay/sandbox/remotion-registry/install.cjs'],
                       cwd='/tmp/project', check=True, timeout=500, stdout=subprocess.DEVNULL,
                       env={'PATH': '/usr/local/bin:/usr/bin:/bin',
                            'RELAY_REGISTRY_TRANSPORT': os.environ.get('RELAY_REGISTRY_TRANSPORT', 'tcp'),
                            **({'RELAY_REGISTRY_SOURCE_LOCK_SHA256': os.environ['RELAY_REGISTRY_SOURCE_LOCK_SHA256']}
                               if 'RELAY_REGISTRY_SOURCE_LOCK_SHA256' in os.environ else {}),
                            'RELAY_REGISTRY_GATEWAY_ADDRESS': os.environ['RELAY_REGISTRY_GATEWAY_ADDRESS']})
    finally:
        if bridge:
            bridge.shutdown()
            bridge.server_close()
    # Opaque regular-file records only; the host must never extract them.
    if os.environ.get('RELAY_REGISTRY_EXPORT') == '1':
        export_project('/tmp/project', sys.stdout.buffer)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('registry-installer-failed', file=sys.stderr)
        sys.exit(1)

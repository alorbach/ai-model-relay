"""Fixed egress-isolated bootstrap; no client host paths or npm settings."""
import json
import os
from pathlib import Path
import subprocess
import sys

from project_zip import extract_project
from installed_project import extract_installed

MAX_INPUT = 64 * 1024 * 1024


def main():
    os.umask(0o077)
    home = Path('/tmp/home')
    home.mkdir(exist_ok=True)
    # Probe receives no project bytes and invokes only immutable image code.
    if os.environ.get('RELAY_REMOTION_MODE') == 'probe':
        subprocess.run(['/usr/local/bin/node', '/opt/relay/gpu.cjs'], check=True)
        return
    if os.environ.get('RELAY_REMOTION_MODE') == 'installed':
        extract_installed(sys.stdin.buffer, '/tmp/project')
        Path('/tmp/project/public').mkdir(exist_ok=True)
        env = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': '/tmp/home',
               'XDG_CACHE_HOME': '/tmp/cache',
               'NVIDIA_DRIVER_CAPABILITIES': 'graphics,utility,compute',
               'RELAY_REMOTION_SETTINGS': os.environ['RELAY_REMOTION_SETTINGS']}
        subprocess.run(['/usr/local/bin/node', '/opt/relay/render.cjs'],
                       cwd='/tmp/project', env=env, stdout=sys.stdout.buffer,
                       stderr=sys.stderr.buffer, check=True)
        return
    archive = Path('/tmp/project.zip')
    size = 0
    with archive.open('xb') as output:
        while data := sys.stdin.buffer.read(65536):
            size += len(data)
            if size > MAX_INPUT:
                raise ValueError('input-limit')
            output.write(data)
    digest = extract_project(archive, '/tmp/project')
    Path('/tmp/project/public').mkdir(exist_ok=True)
    expected = Path('/opt/relay/cache-lock-sha256').read_text().strip()
    if digest != expected:
        raise ValueError('dependency-cache-miss')
    env = {
        'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': '/tmp/home',
        'XDG_CACHE_HOME': '/tmp/cache',
        'NVIDIA_DRIVER_CAPABILITIES': 'graphics,utility,compute',
    }
    # No credential files are mounted. --network none also prevents direct
    # requests if npm changes its interpretation of registry/proxy flags.
    install_offline(env)
    env['RELAY_REMOTION_SETTINGS'] = os.environ['RELAY_REMOTION_SETTINGS']
    subprocess.run(['/usr/local/bin/node', '/opt/relay/render.cjs'],
                   cwd='/tmp/project', env=env, stdout=sys.stdout.buffer,
                   stderr=sys.stderr.buffer, check=True)


def install_offline(env):
    # npm needs writable cache bookkeeping; the image cache stays immutable.
    # The cache belongs to this one ephemeral job, never another owner.
    import shutil
    shutil.copytree('/opt/relay/npm-cache', '/tmp/npm-cache')
    for directory, subdirs, files in os.walk('/tmp/npm-cache'):
        os.chmod(directory, 0o700)
        for filename in files:
            os.chmod(os.path.join(directory, filename), 0o600)
    for kind in ('user', 'global'):
        with Path('/tmp/relay-npm-' + kind + 'rc').open('x'):
            pass
    subprocess.run([
        '/usr/local/bin/npm', 'ci', '--offline', '--ignore-scripts',
        '--no-audit', '--no-fund', '--update-notifier=false',
        '--userconfig=/tmp/relay-npm-userrc', '--globalconfig=/tmp/relay-npm-globalrc',
        '--cache=/tmp/npm-cache', '--registry=https://registry.npmjs.org/',
    ], cwd='/tmp/project', env=env, stdout=sys.stderr, check=True)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        # No archive contents, package metadata or project logs cross stdout.
        print('remotion-bootstrap-failed', file=sys.stderr)
        sys.exit(1)

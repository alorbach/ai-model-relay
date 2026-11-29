"""Bounded extraction of an untrusted project, used only inside the container."""
import hashlib
import json
import os
import re
import stat
import zipfile
from pathlib import Path

MAX_FILES = 2048
MAX_UNPACKED = 256 * 1024 * 1024
MAX_FILE = 64 * 1024 * 1024
MAX_METADATA = 2 * 1024 * 1024


def extract_project(archive, root):
    root = Path(root)
    root.mkdir(mode=0o700)
    with zipfile.ZipFile(archive) as zipped:
        entries = zipped.infolist()
        if not entries or len(entries) > MAX_FILES:
            raise ValueError('project-entry-limit')
        total = 0
        paths = set()
        for entry in entries:
            # ZipInfo normalizes native separators on Windows and truncates
            # filenames at NUL; inspect the original central-directory name.
            name = entry.orig_filename
            parts = name.rstrip('/').split('/')
            mode = entry.external_attr >> 16
            if (not name or len(name.encode('utf-8')) > 512 or chr(92) in name
                    or chr(0) in name or any(p in ('', '.', '..') for p in parts)
                    or any(not re.fullmatch(r'[A-Za-z0-9_@.+ -]+', p) for p in parts)
                    or any(p.endswith((' ', '.')) for p in parts)
                    or parts[0].lower() in ('node_modules', '.git', '.npm', '.cache')
                    or any(p.lower() in ('.npmrc', '.env', '.yarnrc', '.yarnrc.yml') for p in parts)
                    or (stat.S_IFMT(mode) not in (0, stat.S_IFREG, stat.S_IFDIR))
                    or entry.flag_bits & 1
                    or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
                raise ValueError('unsafe-project-path')
            canonical = '/'.join(parts).casefold()
            if canonical in paths:
                raise ValueError('duplicate-project-path')
            paths.add(canonical)
            total += entry.file_size
            if entry.file_size > MAX_FILE or total > MAX_UNPACKED:
                raise ValueError('project-size-limit')
        for entry in entries:
            target = root.joinpath(*entry.filename.rstrip('/').split('/'))
            if entry.is_dir():
                target.mkdir(parents=True, exist_ok=True, mode=0o700)
                continue
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            count = 0
            # Metadata is validated first; there are no archive-supplied links.
            # Exclusive creation also rejects file/directory prefix collisions.
            with zipped.open(entry) as source, target.open('xb') as output:
                while data := source.read(65536):
                    count += len(data)
                    if count > entry.file_size or count > MAX_FILE:
                        raise ValueError('project-size-limit')
                    output.write(data)
            if count != entry.file_size:
                raise ValueError('project-size-mismatch')
    for required in ('package.json', 'package-lock.json', 'src/index.tsx'):
        if not (root / required).is_file():
            raise ValueError('project-file-required')
    lock_bytes = (root / 'package-lock.json').read_bytes()
    package_bytes = (root / 'package.json').read_bytes()
    if max(len(lock_bytes), len(package_bytes)) > MAX_METADATA:
        raise ValueError('project-metadata-limit')
    package = json.loads(package_bytes)
    lock = json.loads(lock_bytes)
    if not isinstance(package, dict) or not isinstance(lock, dict) or lock.get('lockfileVersion') != 3:
        raise ValueError('unsupported-project-lock')
    # Never permit local/Git/foreign-registry dependency resolution, even in
    # offline mode. npm lifecycle scripts are separately disabled by bootstrap.
    packages = lock.get('packages')
    if not isinstance(packages, dict):
        raise ValueError('unsupported-project-lock')
    for name, item in packages.items():
        if not isinstance(item, dict) or item.get('link'):
            raise ValueError('unsupported-project-dependency')
        if name:
            resolved = item.get('resolved', '')
            if (not isinstance(resolved, str)
                    or not re.fullmatch(r'https://registry[.]npmjs[.]org/[A-Za-z0-9_@./%+~-]+', resolved)
                    or not re.fullmatch(r'sha512-[A-Za-z0-9+/]+={0,2}', item.get('integrity', ''))):
                raise ValueError('unsupported-project-dependency')
    return hashlib.sha256(lock_bytes).hexdigest()

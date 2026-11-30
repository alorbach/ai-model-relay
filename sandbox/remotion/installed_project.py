"""Bounded regular-file handoff. Run only inside disposable containers.

The host relays opaque bytes and never extracts this format. It deliberately
has no links, directory records, compression, ownership, or arbitrary modes.
"""
import json
import os
from pathlib import Path
import stat

MAGIC = b'RELAY-REMOTION-FILES-1\n'
MAX_FILES = 30000
MAX_DIRECTORIES = 30000
MAX_TOTAL = 1024 ** 3
MAX_FILE = 64 * 1024 ** 2
MAX_HEADER = 2048
MAX_WIRE = MAX_TOTAL + (MAX_FILES + 1) * MAX_HEADER + len(MAGIC)


def parts_for(name):
    if (not isinstance(name, str) or not name or len(name) > 512
            or any(ord(c) < 32 or ord(c) > 126 or c in '\\:' for c in name)):
        raise ValueError('handoff-path-invalid')
    parts = name.split('/')
    if any(p in ('', '.', '..') or p.endswith((' ', '.')) for p in parts):
        raise ValueError('handoff-path-invalid')
    return parts


def header(output, record):
    encoded = json.dumps(record, separators=(',', ':')).encode('ascii') + b'\n'
    if len(encoded) > MAX_HEADER:
        raise ValueError('handoff-header-limit')
    output.write(encoded)


def export_project(root, output):
    root = Path(root)
    count = total = entries = 0
    seen = set()
    output.write(MAGIC)
    # npm's generated command aliases are links. Renderer uses APIs/absolute
    # image commands and never PATH entries from node_modules/.bin.
    for directory, dirs, files in os.walk(root, followlinks=False):
        parent = Path(directory)
        dirs.sort()
        files.sort()
        if parent.name == 'node_modules' and '.bin' in dirs:
            dirs.remove('.bin')
        entries += len(dirs) + len(files)
        if entries > MAX_FILES:
            raise ValueError('handoff-entry-limit')
        for name in dirs:
            entry = parent / name
            parts_for(entry.relative_to(root).as_posix())
            if not stat.S_ISDIR(entry.lstat().st_mode):
                raise ValueError('handoff-file-type')
        for name in files:
            entry = parent / name
            relative = entry.relative_to(root).as_posix()
            parts_for(relative)
            key = relative.casefold()
            if key in seen:
                raise ValueError('handoff-duplicate')
            seen.add(key)
            info = entry.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError('handoff-file-type')
            count += 1
            total += info.st_size
            if count > MAX_FILES or info.st_size > MAX_FILE or total > MAX_TOTAL:
                raise ValueError('handoff-size-limit')
            descriptor = os.open(entry, os.O_RDONLY | os.O_NOFOLLOW)
            with os.fdopen(descriptor, 'rb') as source:
                opened = os.fstat(source.fileno())
                if (opened.st_dev, opened.st_ino, opened.st_size) != (info.st_dev, info.st_ino, info.st_size):
                    raise ValueError('handoff-file-changed')
                header(output, {'p': relative, 'n': info.st_size, 'x': bool(info.st_mode & 0o111)})
                remaining = info.st_size
                while remaining:
                    chunk = source.read(min(65536, remaining))
                    if not chunk:
                        raise ValueError('handoff-file-changed')
                    output.write(chunk)
                    remaining -= len(chunk)
                if source.read(1):
                    raise ValueError('handoff-file-changed')
    header(output, {'end': True, 'count': count, 'bytes': total})


def read_exact(source, size):
    chunks = []
    while size:
        chunk = source.read(size)
        if not chunk:
            raise ValueError('handoff-truncated')
        chunks.append(chunk)
        size -= len(chunk)
    return b''.join(chunks)


def unique_record(pairs):
    record = dict(pairs)
    if len(record) != len(pairs):
        raise ValueError('handoff-duplicate-key')
    return record


def extract_installed(source, root):
    if read_exact(source, len(MAGIC)) != MAGIC:
        raise ValueError('handoff-magic')
    root = Path(root)
    root.mkdir(mode=0o700)  # Never merge with existing data.
    seen = set()
    directories = {}
    count = total = 0
    while True:
        line = source.readline(MAX_HEADER + 1)
        if len(line) > MAX_HEADER or not line.endswith(b'\n'):
            raise ValueError('handoff-header-limit')
        record = json.loads(line.decode('ascii'), object_pairs_hook=unique_record)
        if not isinstance(record, dict):
            raise ValueError('handoff-header-invalid')
        if 'end' in record:
            if (set(record) != {'end', 'count', 'bytes'} or record['end'] is not True
                    or type(record['count']) is not int or type(record['bytes']) is not int
                    or record['count'] != count or record['bytes'] != total or source.read(1)):
                raise ValueError('handoff-footer-invalid')
            break
        if set(record) != {'p', 'n', 'x'} or type(record['n']) is not int or type(record['x']) is not bool:
            raise ValueError('handoff-header-invalid')
        parts = parts_for(record['p'])
        # Charge all implicit directories before mkdir. Counting file records
        # alone permits millions of directories from deep disjoint paths.
        key = record['p'].casefold()
        if key in seen or key in directories:
            raise ValueError('handoff-duplicate')
        for depth in range(1, len(parts)):
            parent = '/'.join(parts[:depth])
            folded = parent.casefold()
            if folded in seen or directories.setdefault(folded, parent) != parent:
                raise ValueError('handoff-duplicate')
        if len(directories) > MAX_DIRECTORIES:
            raise ValueError('handoff-directory-limit')
        seen.add(key)
        size = record['n']
        count += 1
        total += size
        if not 0 <= size <= MAX_FILE or total > MAX_TOTAL or count > MAX_FILES:
            raise ValueError('handoff-size-limit')
        target = root.joinpath(*parts)
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                             0o700 if record['x'] else 0o600)
        with os.fdopen(descriptor, 'wb') as output:
            remaining = size
            while remaining:
                chunk = read_exact(source, min(65536, remaining))
                output.write(chunk)
                remaining -= len(chunk)
    for name in ('package.json', 'package-lock.json', 'src/index.tsx'):
        if not (root / name).is_file():
            raise ValueError('handoff-file-required')
    return {'files': count, 'bytes': total}

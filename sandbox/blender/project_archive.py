"""Strict project ZIP extraction, used only inside the disposable renderer.

Never use extractall: archive metadata does not select filesystem object types.
The compressed archive and expanded payload share the existing input budget.
"""
import os
import stat
import struct
import unicodedata
import zipfile

MAX_ENTRIES = 4096
MAX_DIRECTORY_BYTES = 4 * 1024 * 1024
# Blender's factory scene links bundled brushes even when they are unused.
# This immutable image-owned tree contains no operator/user data.
BUNDLED_ASSETS = '/opt/blender/4.5/datafiles/assets'


def project_path(value):
    if not isinstance(value, str) or not value or len(value.encode('utf-8')) > 1024:
        raise ValueError('Invalid project path')
    if '\\' in value or ':' in value or any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise ValueError('Invalid project path')
    parts = value.split('/')
    if len(parts) > 32 or any(p in ('', '.', '..') or p.endswith((' ', '.')) for p in parts):
        raise ValueError('Invalid project path')
    if unicodedata.normalize('NFC', value) != value:
        raise ValueError('Noncanonical project path')
    return value


def validate_local_records(archive, cd_offset):
    """Bind each central entry to one bounded, matching local record.

    ZipFile does not reject local-only extra fields or compare every header
    field. Inspect them before creating any extraction root, including dirs.
    """
    intervals = []
    source = archive.fp
    if archive.start_dir != cd_offset:
        raise ValueError('Project directory offset mismatch')
    offsets = sorted(entry.header_offset for entry in archive.infolist())
    if len(set(offsets)) != len(offsets):
        raise ValueError('Duplicate project local offset')
    boundaries = dict(zip(offsets, offsets[1:] + [cd_offset]))
    for entry in archive.infolist():
        start = entry.header_offset
        if start < 0 or start + 30 > cd_offset:
            raise ValueError('Invalid project local offset')
        source.seek(start)
        header = source.read(30)
        if len(header) != 30:
            raise ValueError('Truncated project local header')
        signature, version, flags, compression, dos_time, dos_date, crc, compressed, size, name_size, extra_size = struct.unpack('<4s5H3I2H', header)
        expected_name = entry.orig_filename.encode('utf-8' if entry.flag_bits & 0x800 else 'cp437')
        year, month, day, hour, minute, second = entry.date_time
        if (signature != b'PK\x03\x04' or extra_size or name_size != len(expected_name) or
                start + 30 + name_size > cd_offset or
                version != entry.extract_version + (entry.reserved << 8) or
                flags != entry.flag_bits or compression != entry.compress_type or
                dos_time != (hour << 11 | minute << 5 | second // 2) or
                dos_date != ((year - 1980) << 9 | month << 5 | day)):
            raise ValueError('Project local header mismatch')
        if source.read(name_size) != expected_name:
            raise ValueError('Project local filename mismatch')
        expected_sizes = (entry.CRC, entry.compress_size, entry.file_size)
        actual_sizes = (crc, compressed, size)
        if actual_sizes != expected_sizes and not (flags & 8 and actual_sizes == (0, 0, 0)):
            raise ValueError('Project local size/CRC mismatch')
        end = start + 30 + name_size + entry.compress_size
        if end > cd_offset:
            raise ValueError('Project entry overlaps directory')
        if flags & 8:
            if end + 12 > cd_offset:
                raise ValueError('Truncated project descriptor')
            source.seek(end)
            descriptor = source.read(min(16, cd_offset - end))
            # A legal unsigned descriptor may itself have CRC 0x08074b50.
            # Disambiguate BOTH layouts against central values and the exact
            # following-record boundary, never by four signature bytes alone.
            unsigned = (end + 12 == boundaries[start] and len(descriptor) >= 12 and
                        struct.unpack('<3I', descriptor[:12]) == expected_sizes)
            signed = (end + 16 == boundaries[start] and len(descriptor) >= 16 and
                      descriptor[:4] == b'PK\x07\x08' and
                      struct.unpack('<3I', descriptor[4:16]) == expected_sizes)
            if not unsigned and not signed:
                raise ValueError('Project descriptor mismatch')
            end += 12 if unsigned else 16
        intervals.append((start, end))
    boundary = 0
    for start, end in sorted(intervals):
        if start != boundary:
            raise ValueError('Project local record overlap or gap')
        boundary = end
    if boundary != cd_offset:
        raise ValueError('Project local directory boundary mismatch')


def extract_project(archive_path, root, selected, budget):
    selected = project_path(selected)
    if not selected.lower().endswith('.blend'):
        raise ValueError('A blend project entry is required')
    archive_bytes = os.stat(archive_path).st_size
    # Bound central-directory allocation BEFORE ZipFile materializes its list.
    # Input ZIP64 and comments are deliberately unsupported; output ZIP64 is unrelated.
    with open(archive_path, 'rb') as source:
        if archive_bytes < 22 or archive_bytes >= budget:
            raise ValueError('Project input limit')
        source.seek(-22, os.SEEK_END)
        end = struct.unpack('<4s4H2IH', source.read(22))
        magic, disk, cd_disk, disk_count, count, cd_size, cd_offset, comment = end
        if (magic != b'PK\x05\x06' or disk or cd_disk or comment or
                disk_count != count or not 1 <= count <= MAX_ENTRIES or
                cd_size > MAX_DIRECTORY_BYTES or cd_offset + cd_size != archive_bytes - 22):
            raise ValueError('Unsupported project directory')
    with zipfile.ZipFile(archive_path) as archive:
        entries = archive.infolist()
        if len(entries) != count:
            raise ValueError('Project directory mismatch')
        paths = {}
        total = archive_bytes
        for entry in entries:
            directory = entry.is_dir()
            raw = entry.orig_filename
            if raw != entry.filename or entry.extra:
                # Reject alternate encodings/Unicode names, ZIP64 and extra-field variants.
                raise ValueError('Unsupported project metadata')
            name = project_path(raw[:-1] if directory else raw)
            key = name.casefold()
            mode = entry.external_attr >> 16
            kind = stat.S_IFMT(mode)
            if (key in paths or entry.flag_bits & ~0x808 or entry.compress_type not in
                    (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED) or
                    kind not in (0, stat.S_IFDIR if directory else stat.S_IFREG) or
                    (directory and (entry.file_size or entry.compress_size)) or
                    entry.file_size > max(1024 * 1024, entry.compress_size * 100)):
                raise ValueError('Unsupported project entry')
            paths[key] = (name, directory, entry)
            total += entry.file_size
            if total > budget:
                raise ValueError('Expanded project limit')
        for name, _, _ in paths.values():
            parts = name.split('/')
            for i in range(1, len(parts)):
                parent = paths.get('/'.join(parts[:i]).casefold())
                if parent and not parent[1]:
                    raise ValueError('Project file/directory conflict')
        chosen = paths.get(selected.casefold())
        if not chosen or chosen[0] != selected or chosen[1]:
            raise ValueError('Project entry missing')
        validate_local_records(archive, cd_offset)
        # Fresh private root, no archive-created links, exclusively new regular files.
        os.mkdir(root, 0o700)
        actual = archive_bytes
        for name, directory, entry in paths.values():
            destination = os.path.join(root, *name.split('/'))
            if directory:
                os.makedirs(destination, mode=0o700, exist_ok=True)
                continue
            os.makedirs(os.path.dirname(destination), mode=0o700, exist_ok=True)
            with archive.open(entry) as source, open(destination, 'xb') as target:
                written = 0
                while True:
                    block = source.read(65536)
                    if not block:
                        break
                    written += len(block)
                    actual += len(block)
                    if actual > budget or written > entry.file_size:
                        raise ValueError('Expanded project limit')
                    target.write(block)
                if written != entry.file_size:
                    raise ValueError('Truncated project entry')
        return os.path.join(root, *selected.split('/'))


def verify_project_references(bpy, root):
    """Reject unresolved/outside dependencies instead of rendering missing assets.

    Packed data is skipped by Blender; other paths must exist in the project or
    the immutable bundled asset tree. Patterns/UDIM/sequences require packing.
    """
    root = os.path.realpath(root)
    allowed_roots = [root, os.path.realpath(BUNDLED_ASSETS)]
    for reference in bpy.utils.blend_paths(absolute=True, packed=False, local=False):
        candidate = os.path.realpath(reference)
        if not any(os.path.commonpath([allowed, candidate]) == allowed for allowed in allowed_roots) or not os.path.exists(candidate):
            raise ValueError('Project dependency missing or outside project')

import importlib.util
import io
import os
from pathlib import Path
import stat
import struct
import tempfile
import types
import unittest
from unittest.mock import patch
import warnings
import zipfile
import zlib

spec = importlib.util.spec_from_file_location('project_archive', Path(__file__).parents[1] / 'sandbox/blender/project_archive.py')
project = importlib.util.module_from_spec(spec)
spec.loader.exec_module(project)


class ProjectTests(unittest.TestCase):
    def run_zip(self, entries, selected='scene/main.blend', budget=1024 * 1024, mutate=None):
        with tempfile.TemporaryDirectory() as work:
            archive = Path(work) / 'input.zip'
            with warnings.catch_warnings():
                warnings.simplefilter('ignore')
                with zipfile.ZipFile(archive, 'w', compression=zipfile.ZIP_DEFLATED) as target:
                    for name, value in entries:
                        target.writestr(name, value)
            if mutate:
                archive.write_bytes(mutate(bytearray(archive.read_bytes())))
            root = Path(work) / 'project'
            selected_path = project.extract_project(str(archive), str(root), selected, budget)
            return Path(selected_path).read_bytes(), (root / 'assets/texture.png').exists()

    def test_nested_assets_and_explicit_entry(self):
        for compression in [zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED]:
            main = zipfile.ZipInfo('scene/main.blend')
            main.compress_type = compression
            self.assertEqual(self.run_zip([(main, b'BLENDER'), ('assets/texture.png', b'pixels')]), (b'BLENDER', True))

    def test_bad_paths(self):
        for name in ['../outside', '/absolute', 'C:/drive', 'a//b', 'a/./b', 'a/../b', 'a:stream', 'a./b', 'e\u0301']:
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.run_zip([('scene/main.blend', b'BLENDER'), (name, b'x')])
        # Windows' ZIP writer canonicalizes backslashes; mutate actual wire names.
        with self.assertRaises(ValueError):
            self.run_zip([('scene/main.blend', b'BLENDER'), ('a/b', b'x')],
                         mutate=lambda b: b.replace(b'a/b', b'a\\b'))

    def test_duplicate_conflict_and_missing(self):
        for entries in [[('scene/main.blend', b'a'), ('scene/MAIN.blend', b'b')],
                        [('scene/main.blend', b'a'), ('scene', b'b')],
                        [('scene/main.blend', b'a'), ('scene/main.blend', b'b')],
                        [('other.blend', b'a')]]:
            with self.assertRaises(ValueError):
                self.run_zip(entries)

    def test_special_files(self):
        for kind in [stat.S_IFLNK, stat.S_IFIFO, stat.S_IFSOCK, stat.S_IFCHR]:
            item = zipfile.ZipInfo('link')
            item.create_system = 3
            item.external_attr = (kind | 0o777) << 16
            with self.assertRaises(ValueError):
                self.run_zip([('scene/main.blend', b'a'), (item, b'target')])

    def test_budget_ratio_and_metadata_limits(self):
        with self.assertRaises(ValueError):
            self.run_zip([('scene/main.blend', os.urandom(8000))], budget=9000)
        with self.assertRaises(ValueError):
            self.run_zip([('scene/main.blend', b'a' * (2 * 1024 * 1024))], budget=4 * 1024 * 1024)
        with self.assertRaises(ValueError):
            self.run_zip([('scene/main.blend', b'a')], mutate=lambda b: b + b'trailer')
        def count_bomb(data):
            struct.pack_into('<HH', data, len(data) - 14, 65535, 65535)
            return data
        with self.assertRaises(ValueError):
            self.run_zip([('scene/main.blend', b'a')], mutate=count_bomb)

    def test_crc_corruption(self):
        def corrupt(data):
            offset = data.index(b'PK\x01\x02')
            data[offset + 16] ^= 1
            return data
        with self.assertRaises((zipfile.BadZipFile, ValueError)):
            self.run_zip([('scene/main.blend', b'BLENDER')], mutate=corrupt)

    def test_local_only_extra_rejected(self):
        def local_extra(data):
            name_size = struct.unpack_from('<H', data, 26)[0]
            data[30 + name_size:30 + name_size] = b'\xfe\xca\x00\x00'
            struct.pack_into('<H', data, 28, 4)
            end_offset = len(data) - 22
            old_cd = struct.unpack_from('<I', data, end_offset + 16)[0]
            struct.pack_into('<I', data, end_offset + 16, old_cd + 4)
            # This is a readable archive with no CENTRAL extra fields: the old
            # validation accepted it and ZipFile silently skipped the local extra.
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                self.assertEqual(archive.infolist()[0].extra, b'')
                self.assertEqual(archive.read('scene/main.blend'), b'BLENDER')
            return data
        with self.assertRaisesRegex(ValueError, 'local header mismatch'):
            self.run_zip([('scene/main.blend', b'BLENDER')], mutate=local_extra)

    def test_local_header_mismatches_and_bounds_rejected(self):
        for offset, fmt, value in [(4, '<H', 45), (6, '<H', 8), (8, '<H', 0),
                                    (10, '<H', 1), (12, '<H', 1), (14, '<I', 123),
                                    (18, '<I', 99999), (22, '<I', 99999), (26, '<H', 65535)]:
            def corrupt(data, offset=offset, fmt=fmt, value=value):
                struct.pack_into(fmt, data, offset, value)
                return data
            with self.subTest(offset=offset), self.assertRaises(ValueError):
                self.run_zip([('scene/main.blend', b'BLENDER')], mutate=corrupt)
        def duplicate_offset(data):
            first = data.index(b'PK\x01\x02')
            second = data.index(b'PK\x01\x02', first + 4)
            struct.pack_into('<I', data, second + 42, 0)
            return data
        with self.assertRaises(ValueError):
            self.run_zip([('scene/main.blend', b'BLENDER'), ('asset.png', b'pixels')], mutate=duplicate_offset)
        def beyond_directory(data):
            first = data.index(b'PK\x01\x02')
            struct.pack_into('<I', data, first + 42, first)
            return data
        with self.assertRaises(ValueError):
            self.run_zip([('scene/main.blend', b'BLENDER')], mutate=beyond_directory)

    def test_streaming_zip_descriptor(self):
        class NonSeekable(io.BytesIO):
            def seek(self, *args):
                raise OSError('stream')
        output = NonSeekable()
        with zipfile.ZipFile(output, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr('scene/main.blend', b'BLENDER')
            archive.writestr('assets/texture.png', b'pixels')
        raw = output.getvalue()
        self.assertEqual(self.run_zip([], mutate=lambda unused: raw), (b'BLENDER', True))
        def corrupt_descriptor(unused):
            data = bytearray(raw)
            offset = data.index(b'PK\x07\x08')
            data[offset + 4] ^= 1
            return data
        with self.assertRaisesRegex(ValueError, 'descriptor mismatch'):
            self.run_zip([], mutate=corrupt_descriptor)

    def test_unsigned_descriptor_crc_equal_to_signature(self):
        class NonSeekable(io.BytesIO):
            def seek(self, *args):
                raise OSError('stream')
        # This four-byte payload has a CRC equal to the optional DD signature.
        payload = bytes.fromhex('ac0a7ad5')
        self.assertEqual(zlib.crc32(payload), 0x08074b50)
        output = NonSeekable()
        with zipfile.ZipFile(output, 'w', compression=zipfile.ZIP_STORED) as archive:
            archive.writestr('scene/main.blend', payload)
        raw = bytearray(output.getvalue())
        name_size = struct.unpack_from('<H', raw, 26)[0]
        descriptor_offset = 30 + name_size + len(payload)
        self.assertEqual(raw[descriptor_offset:descriptor_offset + 8], b'PK\x07\x08PK\x07\x08')
        # Both the signed and unsigned representations must work.
        self.assertEqual(self.run_zip([], mutate=lambda unused: raw), (payload, False))
        del raw[descriptor_offset:descriptor_offset + 4]
        eocd = len(raw) - 22
        central_offset = struct.unpack_from('<I', raw, eocd + 16)[0]
        struct.pack_into('<I', raw, eocd + 16, central_offset - 4)
        self.assertEqual(self.run_zip([], mutate=lambda unused: raw), (payload, False))
        # No layout is accepted if central sizes/boundaries do not agree.
        raw[descriptor_offset + 4] ^= 1
        with self.assertRaisesRegex(ValueError, 'descriptor mismatch'):
            self.run_zip([], mutate=lambda unused: raw)

    def test_encryption_extra_fields_and_compression_rejected(self):
        for field, value in [(8, 1), (10, zipfile.ZIP_BZIP2)]:
            def corrupt(data, field=field, value=value):
                offset = data.index(b'PK\x01\x02')
                struct.pack_into('<H', data, offset + field, value)
                return data
            with self.assertRaises(ValueError):
                self.run_zip([('scene/main.blend', b'BLENDER')], mutate=corrupt)
        item = zipfile.ZipInfo('scene/main.blend')
        item.extra = b'\xfe\xca\x00\x00'
        with self.assertRaises(ValueError):
            self.run_zip([(item, b'BLENDER')])

    def test_reference_containment_and_missing(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work) / 'project'
            root.mkdir()
            asset = root / 'texture.png'
            asset.write_bytes(b'pixels')
            def fake(paths):
                def blend_paths(**kwargs):
                    self.assertEqual(kwargs, dict(absolute=True, packed=False, local=False))
                    return paths
                return types.SimpleNamespace(utils=types.SimpleNamespace(blend_paths=blend_paths))
            project.verify_project_references(fake([str(asset)]), str(root))
            bundled = Path(work) / 'image-owned-assets'
            bundled.mkdir()
            brush = bundled / 'factory-brush.blend'
            brush.write_bytes(b'BLENDER')
            with patch.object(project, 'BUNDLED_ASSETS', str(bundled)):
                project.verify_project_references(fake([str(asset), str(brush)]), str(root))
                for reference in [str(bundled / 'missing'), str(Path(work) / 'image-owned-assets-evil' / 'file')]:
                    with self.assertRaises(ValueError):
                        project.verify_project_references(fake([reference]), str(root))
            for reference in [str(Path(work) / 'outside'), str(root / 'missing'), '/etc/passwd']:
                with self.assertRaises(ValueError):
                    project.verify_project_references(fake([reference]), str(root))


if __name__ == '__main__':
    unittest.main()

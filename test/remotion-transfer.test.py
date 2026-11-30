import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('installed_project', Path(__file__).resolve().parents[1] / 'sandbox/remotion/installed_project.py')
TRANSFER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(TRANSFER)


class TransferTests(unittest.TestCase):
    def setUp(self):
        # Production requires Linux O_NOFOLLOW. Windows exercises record/path
        # validation only; Linux-only file-type tests below require the kernel.
        if not hasattr(TRANSFER.os, 'O_NOFOLLOW'):
            mocked = patch.object(TRANSFER.os, 'O_NOFOLLOW', 0, create=True)
            mocked.start()
            self.addCleanup(mocked.stop)

    def payload(self, records, trailing=b''):
        stream = io.BytesIO(TRANSFER.MAGIC)
        stream.seek(0, 2)
        count = total = 0
        for name, data in records:
            TRANSFER.header(stream, {'p': name, 'n': len(data), 'x': False})
            stream.write(data)
            count += 1
            total += len(data)
        TRANSFER.header(stream, {'end': True, 'count': count, 'bytes': total})
        stream.write(trailing)
        stream.seek(0)
        return stream

    def test_roundtrip(self):
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / 'source'
            source.mkdir()
            for name, data in [('package.json', b'{}'), ('package-lock.json', b'{}'),
                               ('src/index.tsx', b'// project'), ('node_modules/a/index.js', b'exports.x=1')]:
                entry = source / name
                entry.parent.mkdir(parents=True, exist_ok=True)
                entry.write_bytes(data)
            data = io.BytesIO()
            TRANSFER.export_project(source, data)
            data.seek(0)
            target = Path(temporary) / 'target'
            result = TRANSFER.extract_installed(data, target)
            self.assertEqual(result['files'], 4)
            self.assertEqual((target / 'src/index.tsx').read_bytes(), b'// project')

    def test_unsafe_paths_duplicates_prefixes_and_trailing_data(self):
        for names in [['/escape'], ['../escape'], ['a/../escape'], ['C:/escape'],
                      ['a\\escape'], ['a//escape'], ['a\x00escape'], ['a.'],
                      ['a', 'A'], ['a', 'A/child'], ['a/child', 'A'], ['a/child', 'A/other']]:
            with self.subTest(names=names), tempfile.TemporaryDirectory() as temporary:
                with self.assertRaises((ValueError, OSError)):
                    TRANSFER.extract_installed(self.payload([(name, b'x') for name in names]), Path(temporary) / 'out')
                self.assertFalse((Path(temporary) / 'escape').exists())
        with tempfile.TemporaryDirectory() as temporary:
            with self.assertRaises(ValueError):
                TRANSFER.extract_installed(self.payload([], b'evil'), Path(temporary) / 'out')

    def test_limits_and_truncation(self):
        for raw in [TRANSFER.MAGIC + b'x' * 2049, TRANSFER.MAGIC + b'{}\n', b'bad',
                    TRANSFER.MAGIC + json.dumps({'p': 'a', 'n': 2 ** 40, 'x': False}).encode() + b'\n',
                    TRANSFER.MAGIC + b'{"p":"a","n":5,"x":false}\n123',
                    TRANSFER.MAGIC + b'{"p":"../bad","p":"a","n":0,"x":false}\n',
                    TRANSFER.MAGIC + '{"p":"a","n":0,"x":false}\n'.encode('utf-16')]:
            with tempfile.TemporaryDirectory() as temporary, self.assertRaises(ValueError):
                TRANSFER.extract_installed(io.BytesIO(raw), Path(temporary) / 'out')
        with tempfile.TemporaryDirectory() as temporary, patch.object(TRANSFER, 'MAX_FILES', 1), self.assertRaises(ValueError):
            TRANSFER.extract_installed(self.payload([('a', b''), ('b', b'')]), Path(temporary) / 'out')
        with tempfile.TemporaryDirectory() as temporary, patch.object(TRANSFER, 'MAX_TOTAL', 1), self.assertRaises(ValueError):
            TRANSFER.extract_installed(self.payload([('a', b'12')]), Path(temporary) / 'out')

    def test_no_merge_or_special_records(self):
        with tempfile.TemporaryDirectory() as temporary, self.assertRaises(FileExistsError):
            TRANSFER.extract_installed(self.payload([]), temporary)
        with tempfile.TemporaryDirectory() as temporary, self.assertRaises(ValueError):
            data = io.BytesIO(TRANSFER.MAGIC + b'{"p":"a","n":0,"x":false,"link":"../bad"}\n')
            TRANSFER.extract_installed(data, Path(temporary) / 'out')

    def test_implicit_directory_budget_before_mkdir(self):
        with tempfile.TemporaryDirectory() as temporary, patch.object(TRANSFER, 'MAX_DIRECTORIES', 3):
            target = Path(temporary) / 'out'
            with self.assertRaisesRegex(ValueError, 'directory-limit'):
                TRANSFER.extract_installed(self.payload([('a/b/c/file', b''), ('d/e/f/file', b'')]), target)
            self.assertTrue((target / 'a/b/c/file').is_file())
            self.assertFalse((target / 'd').exists())

    @unittest.skipIf(__import__('os').name == 'nt', 'Unix file types enforced in Linux sandbox')
    def test_links_and_special_files(self):
        import os
        for kind in ('symlink', 'hardlink', 'fifo'):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                (root / 'file').write_bytes(b'x')
                if kind == 'symlink':
                    (root / 'unsafe').symlink_to(root / 'file')
                elif kind == 'hardlink':
                    os.link(root / 'file', root / 'unsafe')
                else:
                    os.mkfifo(root / 'unsafe')
                with self.assertRaises(ValueError):
                    TRANSFER.export_project(root, io.BytesIO())


if __name__ == '__main__':
    unittest.main()

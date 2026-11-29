import hashlib
import io
import json
from pathlib import Path
import shutil
import stat
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'sandbox' / 'remotion'))
from project_zip import extract_project


class ProjectZipTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.root = self.tmp / 'project'

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def archive(self, extra=(), lock=None):
        output = io.BytesIO()
        with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED) as z:
            z.writestr('package.json', '{}')
            z.writestr('package-lock.json', json.dumps(lock or {'lockfileVersion': 3, 'packages': {}}))
            z.writestr('src/index.tsx', 'registerRoot(Root);')
            for name, data in extra:
                if isinstance(name, str):
                    info = zipfile.ZipInfo('placeholder')
                    info.filename = name
                    name = info
                z.writestr(name, data)
        output.seek(0)
        return output

    def test_good_project(self):
        digest = extract_project(self.archive([('public/test.png', b'image')]), self.root)
        self.assertEqual(digest, hashlib.sha256((self.root / 'package-lock.json').read_bytes()).hexdigest())
        self.assertEqual((self.root / 'public/test.png').read_bytes(), b'image')

    def test_traversal_links_and_credentials(self):
        for name in ('../outside', '/absolute', 'C:/drive', 'src/../outside', 'src\\outside', '.npmrc', '.env', 'src/.env', 'node_modules/x.js', '.git/config', 'src/bad.', 'src/bad '):
            with self.subTest(name=name):
                try:
                    with self.assertRaises(ValueError):
                        extract_project(self.archive([(name, 'bad')]), self.root)
                finally:
                    shutil.rmtree(self.root)
        info = zipfile.ZipInfo('src/link')
        info.external_attr = (stat.S_IFLNK | 0o777) << 16
        with self.assertRaises(ValueError):
            extract_project(self.archive([(info, '/etc/passwd')]), self.root)

    def test_case_collisions(self):
        with self.assertRaises(ValueError):
            extract_project(self.archive([('SRC/INDEX.tsx', 'bad')]), self.root)

    def test_file_directory_collision(self):
        with self.assertRaises((ValueError, OSError)):
            extract_project(self.archive([('src', 'bad')]), self.root)

    def test_dependency_sources(self):
        for resolved in ('file:../private', 'git+https://example.com/x', 'https://evil.test/x', 'https://registry.npmjs.org@evil.test/x', 'https://registry.npmjs.org:443/x', 'http://registry.npmjs.org/x'):
            with self.subTest(resolved=resolved):
                lock = {'lockfileVersion': 3, 'packages': {'node_modules/test': {'resolved': resolved, 'integrity': 'sha512-YQ=='}}}
                with self.assertRaises(ValueError):
                    extract_project(self.archive(lock=lock), self.root)
                shutil.rmtree(self.root)

    def test_pinned_image_lock(self):
        lock = json.loads((Path(__file__).resolve().parents[1] / 'sandbox/remotion/package-lock.json').read_text())
        digest = extract_project(self.archive(lock=lock), self.root)
        self.assertEqual(len(digest), 64)

    def test_entry_limit(self):
        with self.assertRaises(ValueError):
            extract_project(self.archive([(f'public/f{i}', '') for i in range(2050)]), self.root)


if __name__ == '__main__':
    unittest.main()

"""Regression tests for the in-build inventory and requirements lock."""
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest


spec = importlib.util.spec_from_file_location('verify_assets', Path(__file__).with_name('verify-assets.py'))
verifier = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verifier)


class InventoryTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.requirements = self.root / 'requirements.lock'
        self.locks = {
            'model': {
                'asr': {'files': [self.entry('asr', 'model.safetensors')]},
                'aligner': {'files': [self.entry('aligner', 'model.safetensors')]},
                'license': [self.entry('license', 'Apache-2.0.txt')],
            },
            'wheel': {'files': [{**self.entry('wheels', 'qwen_asr-0.0.6-py3-none-any.whl'),
                                 'package': 'qwen-asr', 'version': '0.0.6'}]},
            'worker': {'files': [self.entry('code', 'runner.py')]},
            'debian': {'packages': [self.entry('debs', 'ffmpeg.deb', 'filename')]},
        }
        for name in self.locks:
            self.write_lock(name)

    def entry(self, directory, name, key='file'):
        folder = self.root / 'assets' / directory
        folder.mkdir(parents=True, exist_ok=True)
        contents = (directory + name).encode()
        (folder / name).write_bytes(contents)
        return {key: name, 'size': len(contents), 'sha256': hashlib.sha256(contents).hexdigest()}

    def write_lock(self, name):
        (self.root / f'{name}.lock.json').write_text(json.dumps(self.locks[name]), encoding='utf-8')

    def test_writes_pinned_requirements(self):
        verifier.verify(self.root, self.requirements)
        digest = self.locks['wheel']['files'][0]['sha256']
        self.assertEqual(self.requirements.read_text(), f'qwen-asr==0.0.6 --hash=sha256:{digest}\n')

    def test_rejects_extra_file_in_every_group(self):
        for group in ('asr', 'aligner', 'wheels', 'debs', 'license', 'code'):
            with self.subTest(group=group):
                extra = self.root / 'assets' / group / 'extra'
                extra.touch()
                with self.assertRaisesRegex(ValueError, 'unexpected asset inventory'):
                    verifier.verify(self.root, self.requirements)
                extra.unlink()
        self.assertFalse(self.requirements.exists())

    def test_rejects_mutated_weight_with_same_size(self):
        (self.root / 'assets' / 'aligner' / 'model.safetensors').write_bytes(b'X' * len(b'alignermodel.safetensors'))
        with self.assertRaisesRegex(ValueError, 'asset hash or size mismatch'):
            verifier.verify(self.root, self.requirements)

    def test_rejects_path_traversal(self):
        self.locks['debian']['packages'][0]['filename'] = '../ffmpeg.deb'
        self.write_lock('debian')
        with self.assertRaisesRegex(ValueError, 'invalid asset filename'):
            verifier.verify(self.root, self.requirements)

    def test_rejects_package_directives(self):
        self.locks['wheel']['files'][0]['version'] = '0.0.6\n--index-url https://example.org'
        self.write_lock('wheel')
        with self.assertRaisesRegex(ValueError, 'invalid wheel package/version'):
            verifier.verify(self.root, self.requirements)


if __name__ == '__main__':
    unittest.main()

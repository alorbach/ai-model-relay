"""Archive-level regression checks for npm's alternate lockfile precedence."""
import importlib.util
import io
from pathlib import Path
import sys
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'sandbox/remotion'))
SPEC = importlib.util.spec_from_file_location(
    'registry_bootstrap', ROOT / 'sandbox/remotion-registry/bootstrap.py')
BOOTSTRAP = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BOOTSTRAP)


class ShrinkwrapTests(unittest.TestCase):
    def archive(self, extra):
        output = io.BytesIO()
        with zipfile.ZipFile(output, 'w') as zipped:
            zipped.writestr('package.json', '{}')
            zipped.writestr('package-lock.json', '{}')
            for name in extra:
                zipped.writestr(name, '{}')
        output.seek(0)
        return output

    def test_regular_lock_is_supported(self):
        BOOTSTRAP.reject_shrinkwrap(self.archive(['src/index.tsx']))

    def test_shrinkwrap_names_rejected_before_extraction(self):
        for name in ('npm-shrinkwrap.json', 'NPM-SHRINKWRAP.JSON',
                     'Npm-Shrinkwrap.Json', './npm-shrinkwrap.json',
                     'src/npm-shrinkwrap.json', 'src/NPM-SHRINKWRAP.JSON',
                     'src\\npm-shrinkwrap.json', 'npm-shrinkwrap.json/child',
                     '/npm-shrinkwrap.json', '../npm-shrinkwrap.json'):
            with self.subTest(name=name):
                with self.assertRaisesRegex(ValueError, 'shrinkwrap'):
                    BOOTSTRAP.reject_shrinkwrap(self.archive([name]))


if __name__ == '__main__':
    unittest.main()

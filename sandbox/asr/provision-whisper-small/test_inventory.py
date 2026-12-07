"""Build-side exact inventory tests; no package install, Docker or GPU."""
import contextlib
import hashlib
import io
import json
import pathlib
import runpy
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch


class InventoryTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="asr-build-inventory-")
        self.addCleanup(self.temporary.cleanup)
        self.root = pathlib.Path(self.temporary.name).resolve(strict=True)
        self.source = pathlib.Path(__file__).with_name("verify-assets.py")
        for lock, key, folder, field, filename in [("model.lock.json", "files", "model", "file", "model.bin"),
                                                   ("debian.lock.json", "packages", "debs", "filename", "safe.deb"),
                                                   ("worker.lock.json", "files", "code", "file", "worker.py")]:
            directory = self.root / "assets" / folder
            directory.mkdir(parents=True)
            (directory / filename).write_bytes(b"fixture")
            (self.root / lock).write_text(json.dumps({key: [{field: filename, "size": 7, "sha256": hashlib.sha256(b"fixture").hexdigest()}]}))
        (self.root / "runtime-requirements.lock").write_text("test==1.0 --hash=sha256:unused\n")

    def verify(self):
        with patch.object(sys, "argv", [str(self.source), str(self.root)]), patch("importlib.metadata.version", return_value="1.0"), contextlib.redirect_stdout(io.StringIO()):
            return runpy.run_path(str(self.source), run_name="__main__")

    def test_exact_inventory(self):
        self.verify()

    def test_hashes_multiple_chunks_and_closes_handle(self):
        function = self.verify()["sha256_file"]
        data = bytes(range(256)) * 1025
        source = io.BytesIO(data)
        target = SimpleNamespace(open=lambda mode: source)
        self.assertEqual(function(target), hashlib.sha256(data).hexdigest())
        self.assertTrue(source.closed)

    def test_closes_handle_on_read_error(self):
        function = self.verify()["sha256_file"]

        class FailingRead(io.BytesIO):
            def read(self, size=-1):
                raise OSError("synthetic read failure")

        source = FailingRead(b"test")
        with self.assertRaisesRegex(OSError, "synthetic read failure"):
            function(SimpleNamespace(open=lambda mode: source))
        self.assertTrue(source.closed)

    def test_corruption_after_first_chunk_rejected(self):
        data = b"a" * 65536 + b"late payload"
        target = self.root / "assets" / "model" / "model.bin"
        lock = self.root / "model.lock.json"
        manifest = json.loads(lock.read_text())
        manifest["files"][0].update(size=len(data), sha256=hashlib.sha256(data).hexdigest())
        lock.write_text(json.dumps(manifest))
        target.write_bytes(data)
        self.verify()
        target.write_bytes(data[:-1] + b"X")
        with self.assertRaisesRegex(ValueError, "integrity mismatch"):
            self.verify()

    def test_unlocked_deb_model_and_code_rejected(self):
        for folder, filename in [("debs", "injected.deb"), ("model", "injected.bin"), ("code", "injected.py")]:
            with self.subTest(folder=folder):
                extra = self.root / "assets" / folder / filename
                extra.write_text("must never execute")
                with self.assertRaisesRegex(ValueError, "inventory"):
                    self.verify()
                extra.unlink()

    def test_nested_directory_rejected(self):
        (self.root / "assets" / "debs" / "nested").mkdir()
        with self.assertRaisesRegex(ValueError, "inventory"):
            self.verify()

    def test_file_symlink_rejected(self):
        target = self.root / "assets" / "code" / "worker.py"
        outside = self.root / "outside.py"
        outside.write_bytes(target.read_bytes())
        target.unlink()
        try:
            target.symlink_to(outside)
        except OSError:
            self.skipTest("File symlink creation requires Windows privilege; host junction test covers reparse rejection")
        with self.assertRaisesRegex(ValueError, "unsafe"):
            self.verify()


if __name__ == "__main__":
    unittest.main()

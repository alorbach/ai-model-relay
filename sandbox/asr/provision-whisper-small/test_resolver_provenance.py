"""Resolver provenance regression with mocked apt; no network, Docker or GPU."""
import contextlib
import io
import json
import pathlib
import runpy
import unittest
from unittest.mock import patch


class ResolverProvenanceTests(unittest.TestCase):
    def test_resolver_cannot_attest_its_launch_environment(self):
        root = pathlib.Path(__file__).parent
        uris = "'http://deb.debian.org/debian/pool/main/f/ffmpeg/ffmpeg_1.0_amd64.deb' ffmpeg_1.0_amd64.deb 10 MD5Sum:unused\n"
        metadata = "Package: ffmpeg\nVersion: 1.0\nSHA256: " + "a" * 64 + "\n\n"
        output = io.StringIO()
        with patch("subprocess.run") as run, patch("subprocess.check_output", side_effect=[uris, metadata]), contextlib.redirect_stdout(output):
            runpy.run_path(str(root / "resolve-debian.py"), run_name="__main__")
        result = json.loads(output.getvalue())
        self.assertTrue(result["resolver_environment_unverified"])
        self.assertNotIn("base_image", result)
        self.assertEqual(result["intended_base_image"], "sha256:9050d09204aaab04163b536993e3c185049bd7237c62add51959d1c5e4095904")
        self.assertIn("does not attest", result["provenance"])
        self.assertEqual(result["packages"][0]["sha256"], "a" * 64)
        self.assertEqual(run.call_count, 1)

    def test_frozen_lock_is_explicitly_unattested(self):
        lock = json.loads((pathlib.Path(__file__).parent / "debian.lock.json").read_text(encoding="utf-8-sig"))
        self.assertTrue(lock["resolver_environment_unverified"])
        self.assertNotIn("base_image", lock)
        self.assertEqual(len(lock["packages"]), 193)
        self.assertEqual(sum(item["size"] for item in lock["packages"]), 131133348)


if __name__ == "__main__":
    unittest.main()

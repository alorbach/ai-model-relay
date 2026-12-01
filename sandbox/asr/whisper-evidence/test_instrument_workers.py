"""Verify the offline overlay and marker order without loading GPU packages."""
import importlib.util
import os
import pathlib
import shutil
import sys
import tempfile
import unittest
from contextlib import ExitStack
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("instrument_workers", HERE / "instrument-workers.py")
instrumentation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(instrumentation)


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.directory = pathlib.Path(scratch.name)
        for name in ("asr.py", "legacy_asr.py"):
            shutil.copyfile(HERE.parent / name, self.directory / name)

    def test_refuses_unrecognized_parent_worker_before_rewriting(self):
        worker = self.directory / "asr.py"
        original = worker.read_bytes()
        (self.directory / "legacy_asr.py").write_text("print('unrecognized source')", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "unapproved worker source"):
            instrumentation.instrument(self.directory)
        self.assertEqual(worker.read_bytes(), original)

    def run_worker(self, token, duration=480, device="cuda", failafter=False):
        instrumentation.instrument(self.directory)
        worker = self.directory / "asr.py"
        namespace = {"__name__": "instrumented_worker"}
        exec(compile(worker.read_bytes(), str(worker), "exec"), namespace)
        namespace["read_audio"] = lambda stream: (b"", duration)
        trace = []

        def segments():
            trace.append("generated")
            yield SimpleNamespace(text="speech", start=0, end=3, words=[])
            if failafter:
                raise RuntimeError("decoder failed")
            trace.append("exhausted")

        model = SimpleNamespace(model=SimpleNamespace(device=device),
                                transcribe=lambda samples, **kwargs: (segments(), SimpleNamespace(language="en")))
        modules = {
            "ctranslate2": SimpleNamespace(get_cuda_device_count=lambda: 1),
            "faster_whisper": SimpleNamespace(WhisperModel=lambda *args, **kwargs: model),
            "numpy": SimpleNamespace(frombuffer=MagicMock(), float32=object()),
        }
        env = {"RELAY_ASR_SETTINGS": '{"language":"en"}', instrumentation.TOKEN_ENV: token}
        stdout, stderr = MagicMock(), MagicMock()
        with ExitStack() as stack:
            stack.enter_context(patch.dict(sys.modules, modules))
            stack.enter_context(patch.dict(os.environ, env))
            stack.enter_context(patch.object(sys, "stdout", stdout))
            stack.enter_context(patch.object(sys, "stderr", stderr))
            stack.enter_context(patch.object(os, "write", side_effect=lambda fd, data: trace.append(data)))
            try:
                namespace["main"]()
            except (RuntimeError, ValueError) as error:
                trace.append(type(error).__name__)
            if stdout.buffer.write.called:
                trace.append("result")
        return trace

    def test_markers_bracket_real_generator_progress_in_opt_in_mode(self):
        token = "b" * 32
        prefix = f"relay-asr-whisper-v1 {token} ".encode("ascii")
        self.assertEqual(self.run_worker(token), [
            "generated", prefix + b"decoded\n", "exhausted", prefix + b"finished\n", "result",
        ])

    def test_regular_mode_keeps_transcript_protocol_without_markers(self):
        self.assertEqual(self.run_worker("", duration=5), ["generated", "exhausted", "result"])

    def test_requires_cuda_and_long_fixture_before_progress(self):
        self.assertEqual(self.run_worker("b" * 32, device="cpu"), ["ValueError"])

    def test_failed_generator_cannot_claim_completion(self):
        token = "e" * 32
        self.assertEqual(self.run_worker(token, failafter=True), [
            "generated", f"relay-asr-whisper-v1 {token} decoded\n".encode("ascii"), "RuntimeError",
        ])


if __name__ == "__main__":
    unittest.main()

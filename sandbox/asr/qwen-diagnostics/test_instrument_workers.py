"""Exercise the generated diagnostics with no Docker, CUDA or model dependencies."""
import hashlib
import importlib.util
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from contextlib import ExitStack
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("instrument_workers", HERE / "instrument-workers.py")
overlay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(overlay)


class CudaOutOfMemoryError(RuntimeError):
    pass


def fail(error):
    def failing(*args, **kwargs):
        raise error
    return failing


class DiagnosticsTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.directory = pathlib.Path(scratch.name)
        self.legacy = self.directory / "legacy_asr.py"
        self.runner = self.directory / "asr-qwen-runner.py"
        self.manifest = self.directory / "model.json"
        for source, target in [(HERE.parent / self.legacy.name, self.legacy),
                               (HERE.parents[2] / "src" / self.runner.name, self.runner)]:
            # The pinned image build normalizes Windows checkouts to LF before hashing workers.
            target.write_bytes(source.read_bytes().replace(b"\r\n", b"\n"))
        self.manifest.write_text('{"provider":"qwen-asr"}', encoding="utf-8")

    def test_worker_fixtures_match_the_pinned_image_lock(self):
        lock = json.loads((HERE.parent / "provision-qwen-06b" / "worker.lock.json").read_bytes())
        for entry in lock["files"]:
            data = (self.directory / entry["file"]).read_bytes()
            self.assertEqual(len(data), entry["size"])
            self.assertEqual(hashlib.sha256(data).hexdigest(), entry["sha256"])

    def test_patched_workers_match_the_overlay_lock(self):
        overlay.instrument(self.directory)
        lock = json.loads((HERE / "worker.overlay.lock.json").read_bytes())
        for name, digest in lock.items():
            self.assertEqual(hashlib.sha256((self.directory / name).read_bytes()).hexdigest(), digest)

    def test_only_exact_qwen_input_sources_are_written(self):
        original = self.legacy.read_bytes()
        self.manifest.write_text('{"provider":"faster-whisper"}', encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "unapproved Qwen provider"):
            overlay.instrument(self.directory)
        self.manifest.write_text('{"provider":"qwen-aligner"}', encoding="utf-8")
        self.runner.write_text("unexpected worker", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "unapproved worker source"):
            overlay.instrument(self.directory)
        self.assertEqual(self.legacy.read_bytes(), original)

    def test_runner_uses_fixed_exits_without_disclosing_exception_text(self):
        overlay.instrument(self.directory)
        program = compile(self.runner.read_bytes(), self.runner.name, "exec")
        private_error = RuntimeError("Private local runtime detail")
        for mode, phase, code, error in [
            ("align", "imports", 22, private_error),
            ("align", "load", 23, private_error),
            ("transcribe", "load", 23, private_error),
            ("transcribe", "audio", 24, private_error),
            ("align", "inference", 25, private_error),
            ("transcribe", "inference", 25, private_error),
            ("transcribe", "inference", 27, CudaOutOfMemoryError("Private CUDA OOM detail")),
            ("transcribe", "result", 26, private_error),
        ]:
            with self.subTest(mode=mode, phase=phase, code=code):
                reference = "fixture reference text"
                request = {"mode": mode, "audio_path": "fixture.wav", "model": "model", "aligner_model": "aligner",
                           "language": "en", "reference_text": reference, "compute_type": "bfloat16"}
                wave = SimpleNamespace(shape=(16000,))
                result = SimpleNamespace(text=reference, time_stamps=[], language="English")
                inference = fail(error) if phase == "inference" else lambda **kwargs: [result]
                model = SimpleNamespace(align=inference, transcribe=inference)
                load = fail(error) if phase == "load" else lambda *args, **kwargs: model
                qwen = SimpleNamespace(Qwen3ASRModel=SimpleNamespace(from_pretrained=load),
                                       Qwen3ForcedAligner=SimpleNamespace(from_pretrained=load))
                if phase == "result":
                    model.transcribe = lambda **kwargs: iter(fail(error), None)
                modules = {
                    "torch": SimpleNamespace(bfloat16=object(), OutOfMemoryError=CudaOutOfMemoryError),
                    "qwen_asr": None if phase == "imports" else qwen,
                    "qwen_asr.inference.utils": SimpleNamespace(SAMPLE_RATE=16000,
                        normalize_audios=fail(error) if phase == "audio" else lambda path: [wave],
                        split_audio_into_chunks=lambda audio, *args, **kwargs: [(audio, 0)]),
                }
                stdout, stderr = io.StringIO(), io.StringIO()
                with ExitStack() as stack:
                    stack.enter_context(patch.dict(sys.modules, modules))
                    stack.enter_context(patch.dict(os.environ))
                    stack.enter_context(patch.object(sys, "stdin", io.StringIO(json.dumps(request))))
                    stack.enter_context(patch.object(sys, "stdout", stdout))
                    stack.enter_context(patch.object(sys, "stderr", stderr))
                    with self.assertRaises(SystemExit) as caught:
                        exec(program, {"__name__": "__main__"})
                self.assertEqual(caught.exception.code, code)
                self.assertEqual(stdout.getvalue() + stderr.getvalue(), "")

    def test_legacy_propagates_only_reserved_runner_exits_and_keeps_success_shape(self):
        overlay.instrument(self.directory)
        program = compile(self.legacy.read_bytes(), self.legacy.name, "exec")
        for phase, child_status, expected in [
            ("decode", None, 20), ("imports", None, 22), ("cuda", None, 21), ("inference", 25, 25),
            ("inference", 37, 1), ("result", None, 26), ("success", None, None),
        ]:
            with self.subTest(phase=phase, child_status=child_status):
                settings = json.dumps({"language": "en", "reference_text": ""}).encode()
                request = len(settings).to_bytes(4, "big") + settings + b"audio fixture"
                stdout, stderr = io.BytesIO(), io.StringIO()
                output = {"text": "fixture", "language": "English", "words": [{"word": "fixture", "start": 0, "end": 1}]}

                def open_file(path, *args, **kwargs):
                    if path == "/opt/relay/model.json":
                        return io.StringIO('{"provider": "qwen-asr"}')
                    if path == "/tmp/result.json" and args == ("rb",):
                        return io.BytesIO(b"invalid json" if phase == "result" else json.dumps(output).encode())
                    return io.BytesIO()

                def run(arguments, **kwargs):
                    self.assertIs(kwargs["stderr"], subprocess.DEVNULL)
                    if arguments[0] == "/usr/bin/ffmpeg" and phase == "decode":
                        raise subprocess.CalledProcessError(25, arguments, stderr=b"private ffmpeg detail")
                    if arguments[0] == "/usr/bin/python3" and child_status:
                        raise subprocess.CalledProcessError(child_status, arguments, stderr=b"private runner detail")

                torch = None if phase == "imports" else SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: phase != "cuda"))
                wave_file = MagicMock()
                wave_file.__enter__.return_value.getnframes.return_value = 16000
                with ExitStack() as stack:
                    stack.enter_context(patch("builtins.open", side_effect=open_file))
                    stack.enter_context(patch("wave.open", return_value=wave_file))
                    stack.enter_context(patch("subprocess.run", side_effect=run))
                    stack.enter_context(patch.dict(sys.modules, {"torch": torch}))
                    stack.enter_context(patch.object(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(request))))
                    stack.enter_context(patch.object(sys, "stdout", SimpleNamespace(buffer=stdout)))
                    stack.enter_context(patch.object(sys, "stderr", stderr))
                    if expected is not None:
                        with self.assertRaises(SystemExit) as caught:
                            exec(program, {"__name__": "__main__"})
                        self.assertEqual(caught.exception.code, expected)
                    else:
                        exec(program, {"__name__": "__main__"})
                self.assertNotIn("private", stderr.getvalue())
                if expected is None:
                    self.assertEqual(json.loads(stdout.getvalue()), {**output, "duration": 1, "language": "en",
                        "segments": [{"text": "fixture", "start": 0, "end": 1}]})
                else:
                    self.assertEqual(stdout.getvalue(), b"")


if __name__ == "__main__":
    unittest.main()

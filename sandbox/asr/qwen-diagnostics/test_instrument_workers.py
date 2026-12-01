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
retry_spec = importlib.util.spec_from_file_location("qwen_alignment_retry",
    HERE.parent / "qwen-alignment-retry" / "qwen_alignment_retry.py")
retry = importlib.util.module_from_spec(retry_spec)
retry_spec.loader.exec_module(retry)
evidence_spec = importlib.util.spec_from_file_location("qwen_inference_evidence",
    HERE.parent / "qwen-inference-evidence" / "qwen_inference_evidence.py")
evidence = importlib.util.module_from_spec(evidence_spec)
evidence_spec.loader.exec_module(evidence)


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

    def test_alignment_retry_only_patches_the_diagnostic_runner(self):
        with self.assertRaisesRegex(ValueError, "unapproved Qwen diagnostic runner"):
            retry.patch_runner(self.runner.read_bytes())
        overlay.instrument(self.directory)
        patched = retry.patch_runner(self.runner.read_bytes())
        self.assertIn(b"words = AlignmentRetry(", patched)
        self.assertIn(b"chunk_words = retry.recover(", patched)
        self.assertIn(b"if retry.used and not ordered_within(", patched)

    def test_inference_evidence_installs_only_on_pinned_retry_workers(self):
        overlay.instrument(self.directory)
        with self.assertRaisesRegex(ValueError, "unapproved Qwen alignment retry worker"):
            evidence.instrument(self.directory)
        self.runner.write_bytes(retry.patch_runner(self.runner.read_bytes()))
        evidence.instrument(self.directory)
        self.assertEqual(self.runner.read_bytes().count(b"arm_qwen_progress(model, torch)"), 2)
        lock_path = pathlib.Path(evidence.__file__).with_name("worker.overlay.lock.json")
        lock = json.loads(lock_path.read_bytes())
        for file in (self.runner, self.legacy, pathlib.Path(evidence.__file__)):
            self.assertEqual(hashlib.sha256(file.read_bytes().replace(b"\r\n", b"\n")).hexdigest(), lock[file.name])

    def test_patched_runner_retries_bounded_audio_and_returns_source_intervals(self):
        overlay.instrument(self.directory)
        program = retry.patch_runner(self.runner.read_bytes())
        original = [timing("a", 0, .2), timing("b", .5, .7), timing("c", .7, .7), timing("d", .8, 1.1)]
        measured = [timing("b", .12, .25), timing("c", .25, .35), timing("d", .42, .72)]

        def qwen_items(words):
            return SimpleNamespace(items=tuple(SimpleNamespace(text=word["word"], start_time=word["start"],
                                                               end_time=word["end"]) for word in words))

        def transcription(words):
            return SimpleNamespace(text=" ".join(word["word"] for word in words), language="English",
                                   time_stamps=qwen_items(words))

        source = list(range(3000))
        chunks = [(source[:1000], 0), (source[1000:2150] + [-1] * 200, 1), (source[2150:], 2.15)]
        results = [transcription([timing("before", .1, .2)]), transcription(original),
                   transcription([timing("after", 0, .15)])]
        for mode, wav, expected_slice, expected_words in (
            ("align", source[:1150], source[380:1150],
             [original[0], timing("b", .5, .63), timing("c", .63, .73), original[3]]),
            ("transcribe", source, source[1380:2150],
             [timing("before", .1, .2), timing("a", 1, 1.2), timing("b", 1.5, 1.63),
              timing("c", 1.63, 1.73), timing("d", 1.8, 2.1), timing("after", 2.15, 2.3)]),
        ):
            with self.subTest(mode=mode):
                first_pass = [[qwen_items(original)]] if mode == "align" else []
                aligner = SimpleNamespace(align=MagicMock(side_effect=[*first_pass, [qwen_items(measured)]]))
                model = SimpleNamespace(forced_aligner=aligner, transcribe=lambda **kwargs: results)
                modules = {
                    "torch": SimpleNamespace(bfloat16=object()),
                    "qwen_asr": SimpleNamespace(Qwen3ASRModel=SimpleNamespace(from_pretrained=lambda *a, **k: model),
                                               Qwen3ForcedAligner=SimpleNamespace(from_pretrained=lambda *a, **k: aligner)),
                    "qwen_asr.inference.utils": SimpleNamespace(SAMPLE_RATE=1000,
                        normalize_audios=lambda path: [wav], split_audio_into_chunks=lambda *a, **k: chunks),
                    "qwen_alignment_retry": retry,
                }
                request = {"mode": mode, "audio_path": "fixture.wav", "model": "model", "aligner_model": "aligner",
                           "language": "en", "reference_text": "a b c d", "compute_type": "bfloat16"}
                stdout = io.StringIO()
                with patch.dict(sys.modules, modules), patch.dict(os.environ), \
                        patch.object(sys, "stdin", io.StringIO(json.dumps(request))), patch.object(sys, "stdout", stdout):
                    exec(program, {"__name__": "__main__"})
                self.assertEqual(aligner.align.call_count, 2 if mode == "align" else 1)
                if mode == "align":
                    self.assertEqual(aligner.align.call_args_list[0].kwargs,
                                     {"audio": "fixture.wav", "text": "a b c d", "language": "English"})
                self.assertEqual(aligner.align.call_args.kwargs,
                                 {"audio": (expected_slice, 1000), "text": "b c d", "language": "English"})
                self.assertEqual(json.loads(stdout.getvalue())["words"], expected_words)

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


def timing(text, start, end):
    return {"word": text, "start": start, "end": end}


class AlignmentRetryTests(unittest.TestCase):
    def setUp(self):
        self.original = [timing("a", 0, .2), timing("b", .5, .7), timing("c", .7, .7),
                         timing("d", .8, 1.1), timing("e", 1.3, 1.4)]
        self.measured = [timing("b", .12, .25), timing("c", .25, .35), timing("d", .42, .72)]

    def test_one_context_retry_maps_observed_intervals_and_preserves_outer_words(self):
        align = MagicMock(return_value=self.measured)
        attempt = retry.AlignmentRetry(1000, list)
        repaired = attempt.recover(self.original, lambda: [0] * 2000, SimpleNamespace(align=align), "English")
        self.assertEqual(repaired, [self.original[0], timing("b", .5, .63), timing("c", .63, .73),
                                    self.original[3], self.original[4]])
        self.assertEqual(align.call_args.kwargs["text"], "b c d")
        self.assertEqual(len(align.call_args.kwargs["audio"][0]), 840)
        self.assertIs(attempt.recover(repaired, None, None, None), repaired)
        with self.assertRaisesRegex(ValueError, "retry unavailable"):
            attempt.recover(self.original, None, None, None)
        align.assert_called_once()

    def test_invalid_predictions_and_source_boundaries_fail_closed(self):
        for candidate, words, reason in (
            ([timing("x", .12, .25), *self.measured[1:]], self.original, "valid intervals"),
            ([*self.measured[:2], timing("d", .42, .86)], self.original, "valid intervals"),
            ([*self.measured[:2], timing("d", .42, .93)], [*self.original[:3], timing("d", .8, 1.2),
             timing("e", 1.25, 1.4)], "untouched interval"),
            ([timing("b", .12, .56), timing("c", .56, .57), timing("d", .57, .72)], self.original,
             "moved an anchor"),
        ):
            with self.subTest(reason=reason), self.assertRaisesRegex(ValueError, reason):
                attempt = retry.AlignmentRetry(1000, list)
                attempt.recover(words, lambda: [0] * 2000, SimpleNamespace(align=lambda **_: candidate), "English")
        self.assertEqual(retry.chunk_sample_count([(None, 0), (None, 1.25)], 0, 1530, 1000), 1250)
        self.assertEqual(retry.chunk_sample_count([(None, 0), (None, 1.25)], 1, 1530, 1000), 280)

    def test_context_limit_stops_before_model_call(self):
        align = MagicMock()
        words = [*self.original[:2], timing("x" * 257, .7, .7), *self.original[3:]]
        with self.assertRaisesRegex(ValueError, "context exceeds"):
            retry.AlignmentRetry(1000, list).recover(words, lambda: [0] * 2000,
                SimpleNamespace(align=align), "English")
        align.assert_not_called()


class InferenceEvidenceTests(unittest.TestCase):
    def test_forward_marker_follows_device_synchronization_and_expiry_closes_window(self):
        events = []
        register = MagicMock()
        thinker = SimpleNamespace(model=SimpleNamespace(layers=[SimpleNamespace(register_forward_hook=register)]))
        worker = SimpleNamespace(model=SimpleNamespace(thinker=thinker))
        torch = SimpleNamespace(Tensor=SimpleNamespace,
            cuda=SimpleNamespace(synchronize=lambda device: events.append("synchronized")))
        with patch.dict(os.environ, {}, clear=True):
            evidence.arm_qwen_progress(worker, torch)
            register.assert_not_called()
        with patch.dict(os.environ, {evidence.TOKEN_ENV: "a" * 32}), \
                patch.object(evidence.os, "write", side_effect=lambda fd, frame: events.append(frame.split()[-1])), \
                patch.object(evidence, "Event") as event:
            evidence.arm_qwen_progress(worker, torch)
            hook = register.call_args.args[0]
            with self.assertRaisesRegex(RuntimeError, "CUDA progress unconfirmed"):
                hook(None, None, SimpleNamespace(is_cuda=False))
            self.assertEqual(events, [])
            with self.assertRaises(TimeoutError):
                hook(None, None, SimpleNamespace(is_cuda=True, device=SimpleNamespace(index=0)))
        event.return_value.wait.assert_called_once_with(15)
        self.assertEqual(events, ["synchronized", b"forward", b"finished"])


if __name__ == "__main__":
    unittest.main()

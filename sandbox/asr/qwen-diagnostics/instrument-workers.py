"""Add fixed failure exits to the exact offline Qwen workers for operator probes."""
import hashlib
import json
import pathlib
import sys

LEGACY_SHA256 = "67e85052081b995e3f225651a9972e54e91c4c72956908978bfaeeb2c2a8ffe7"
RUNNER_SHA256 = "64b9a06133b4a13915d1b8d5d35180a7d1dd1983d5c90d4111e7546f9fe560d9"


def read_worker(path, digest):
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError("unapproved worker source: " + path.name)
    return data.decode("utf-8")


def replace_once(source, old, new):
    if source.count(old) != 1:
        raise ValueError("unexpected worker source")
    return source.replace(old, new, 1)


def instrument_legacy(source):
    source = replace_once(source, "def main():\n", "_diagnostic_exit = 1\n\n\ndef main():\n    global _diagnostic_exit\n")
    source = replace_once(source, "    duration = decode_audio(sys.stdin.buffer)\n",
                          "    _diagnostic_exit = 20\n    duration = decode_audio(sys.stdin.buffer)\n    _diagnostic_exit = 26\n")
    source = replace_once(source, "            import torch\n",
                          "            _diagnostic_exit = 22\n            import torch\n            _diagnostic_exit = 21\n")
    source = replace_once(source, "            request = {", "            _diagnostic_exit = 26\n            request = {")
    source = replace_once(source, """            subprocess.run(["/usr/bin/python3", "/opt/relay/asr-qwen-runner.py"],
                           input=json.dumps(request).encode(), stdout=output,
                           stderr=subprocess.DEVNULL, check=True)""", """            try:
                subprocess.run(["/usr/bin/python3", "/opt/relay/asr-qwen-runner.py"],
                               input=json.dumps(request).encode(), stdout=output,
                               stderr=subprocess.DEVNULL, check=True)
            except subprocess.CalledProcessError as error:
                raise SystemExit(error.returncode if error.returncode in range(22, 28) else 1) from None""")
    return replace_once(source, "        sys.exit(1)", "        sys.exit(_diagnostic_exit)")


def instrument_runner(source):
    imports = """import torch
from qwen_asr import Qwen3ASRModel, Qwen3ForcedAligner
from qwen_asr.inference.utils import SAMPLE_RATE, normalize_audios, split_audio_into_chunks"""
    source = replace_once(source, imports, "try:\n" + "\n".join("    " + line for line in imports.splitlines()) + """
except Exception:
    raise SystemExit(22) from None

_diagnostic_exit = 26""")
    for function in ("run_alignment", "run_transcription"):
        declaration = f"def {function}(request, dtype):\n"
        source = replace_once(source, declaration, declaration + "    global _diagnostic_exit\n")
    for line, status in (
        ("model = Qwen3ForcedAligner.from_pretrained", 23),
        ("model = Qwen3ASRModel.from_pretrained", 23),
        ("wav = normalize_audios", 24),
        ("result = model.align(", 25),
        ("results = model.transcribe(", 25),
        ("words = collect_words_from_time_stamps(result)", 26),
        ("text_parts = []", 26),
    ):
        source = replace_once(source, "    " + line, f"    _diagnostic_exit = {status}\n    " + line)
    return replace_once(source, 'if __name__ == "__main__":\n    main()', '''if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        if isinstance(error, getattr(torch, "OutOfMemoryError", ())):
            raise SystemExit(27) from None
        raise SystemExit(_diagnostic_exit) from None''')


def instrument(directory):
    manifest = json.loads((directory / "model.json").read_bytes())
    if manifest not in ({"provider": "qwen-asr"}, {"provider": "qwen-aligner"}):
        raise ValueError("unapproved Qwen provider manifest")
    legacy = directory / "legacy_asr.py"
    runner = directory / "asr-qwen-runner.py"
    sources = {
        legacy: instrument_legacy(read_worker(legacy, LEGACY_SHA256)),
        runner: instrument_runner(read_worker(runner, RUNNER_SHA256)),
    }
    for path, source in sources.items():
        compile(source, str(path), "exec")
    for path, source in sources.items():
        path.write_bytes(source.encode("utf-8"))


if __name__ == "__main__":
    instrument(pathlib.Path(sys.argv[1]))

"""Install the operator evidence wire protocol into the exact base workers."""
import hashlib
import pathlib
import sys

ASR_SOURCE_SHA256 = "ed65be860b241c864c1792a38af1db086cb2f4e49dc8e7bcf6520eca6f8cdf81"
LEGACY_SOURCE_SHA256 = "67e85052081b995e3f225651a9972e54e91c4c72956908978bfaeeb2c2a8ffe7"
TOKEN_ENV = "RELAY_ASR_OPERATOR_EVIDENCE_TOKEN"


def replace_once(text, old, new):
    if text.count(old) != 1:
        raise ValueError("unexpected worker source")
    return text.replace(old, new, 1)


def instrument(directory):
    patched = {}
    for name, digest in [("asr.py", ASR_SOURCE_SHA256),
                         ("legacy_asr.py", LEGACY_SOURCE_SHA256)]:
        path = directory / name
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError("unapproved worker source: " + name)
        patched[name] = data.decode("utf-8")

    whisper = replace_once(patched["asr.py"], "import os\n", "import os\nimport re\n")
    whisper = replace_once(
        whisper,
        "    for segment in segments:\n",
        f"""    token = os.environ.get("{TOKEN_ENV}", "")
    if token and (not re.fullmatch(r"[a-f0-9]{{32}}", token) or duration != 480
                  or model.model.device != "cuda"):
        raise ValueError("invalid operator evidence configuration")

    def evidence(event):
        os.write(sys.stderr.fileno(), f"relay-asr-whisper-v1 {{token}} {{event}}\\n".encode("ascii"))

    for segment in segments:
        # The pinned faster-whisper iterator yields after CTranslate2 generation.
        if token and not output_segments and segment.text.strip() and 0 < segment.end <= 30.1:
            evidence("decoded")
""",
    )
    patched["asr.py"] = replace_once(
        whisper,
        "    result = json.dumps(",
        '    if token:\n        evidence("finished")\n    result = json.dumps(',
    )
    patched["legacy_asr.py"] = replace_once(
        patched["legacy_asr.py"],
        "                               stdout=output, stderr=subprocess.DEVNULL, env=env, check=True)",
        f"""                               stdout=output, stderr=None if env.get("{TOKEN_ENV}") else subprocess.DEVNULL,
                               env=env, check=True)""",
    )
    for name, source in patched.items():
        compile(source, name, "exec")
    for name, source in patched.items():
        (directory / name).write_bytes(source.encode("utf-8"))


if __name__ == "__main__":
    instrument(pathlib.Path(sys.argv[1]))

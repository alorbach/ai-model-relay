"""Mark completed CUDA decoder work inside the fixed operator inference."""

import hashlib
import os
from pathlib import Path
import re
import sys
from threading import Event


TOKEN_ENV = "RELAY_ASR_OPERATOR_EVIDENCE_TOKEN"
PARENT_HASHES = {
    "legacy_asr.py": "a26de836792746dad6c956b2305e6284197ff430f57156428124f8ca5dd21436",
    "asr-qwen-runner.py": "61f43d22fa567cf6432e2356c5259c14f6a548ea7b0df1c1b40af8b7960372e3",
}


def arm_qwen_progress(worker_model, torch):
    token = os.environ.get(TOKEN_ENV, "")
    if not token:
        return
    if not re.fullmatch(r"[a-f0-9]{32}", token):
        raise ValueError("invalid Qwen operator evidence token")

    def emit(event):
        os.write(sys.stderr.fileno(), f"relay-asr-qwen-v1 {token} {event}\n".encode("ascii"))

    def after_decoder_layer(_module, _inputs, output):
        if not isinstance(output, torch.Tensor) or not output.is_cuda or output.device.index != 0:
            raise RuntimeError("Qwen CUDA progress unconfirmed")
        torch.cuda.synchronize(output.device)
        emit("forward")
        # Keep the first inference unfinished while the owner cancels it. If
        # that never happens, close the evidence window and fail this probe.
        Event().wait(15)
        emit("finished")
        raise TimeoutError("Qwen operator cancellation was not observed")

    worker_model.model.thinker.model.layers[0].register_forward_hook(after_decoder_layer)


def replace_once(source, old, new):
    if source.count(old) != 1:
        raise ValueError("unexpected Qwen evidence worker source")
    return source.replace(old, new, 1)


def instrument(directory):
    sources = {}
    for name, digest in PARENT_HASHES.items():
        data = (directory / name).read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError("unapproved Qwen alignment retry worker: " + name)
        sources[name] = data.decode("utf-8")

    runner = sources["asr-qwen-runner.py"]
    runner = replace_once(runner, "import sys\n", "import sys\n\nfrom qwen_inference_evidence import arm_qwen_progress\n")
    for call in ("    result = model.align(\n", "    results = model.transcribe(\n"):
        runner = replace_once(runner, call, "    arm_qwen_progress(model, torch)\n" + call)
    sources["asr-qwen-runner.py"] = runner
    sources["legacy_asr.py"] = replace_once(
        sources["legacy_asr.py"], "stderr=subprocess.DEVNULL, check=True)",
        f"stderr=None if os.environ.get({TOKEN_ENV!r}) else subprocess.DEVNULL, check=True)",
    )
    for name, source in sources.items():
        compile(source, name, "exec")
    for name, source in sources.items():
        (directory / name).write_bytes(source.encode("utf-8"))


if __name__ == "__main__":
    instrument(Path(sys.argv[1]))

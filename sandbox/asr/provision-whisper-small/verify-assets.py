"""Offline integrity and inherited Linux dependency checks; never initializes CUDA."""
import hashlib
import importlib.metadata
import json
import pathlib
import sys


def sha256_file(filename):
    digest = hashlib.sha256()
    with filename.open("rb") as source:
        while True:
            block = source.read(65536)
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


root = pathlib.Path(sys.argv[1])
for lock, key, folder, field in [("model.lock.json", "files", "assets/model", "file"),
                                 ("debian.lock.json", "packages", "assets/debs", "filename"),
                                 ("worker.lock.json", "files", "assets/code", "file")]:
    manifest = json.loads((root / lock).read_text(encoding="utf-8-sig"))
    directory = root / folder
    names = [item[field] for item in manifest[key]]
    if directory.is_symlink() or directory.resolve() != directory or not directory.is_dir():
        raise ValueError("unsafe asset directory")
    if len(names) != len(set(names)) or set(item.name for item in directory.iterdir()) != set(names):
        raise ValueError("unexpected asset inventory")
    for item in manifest[key]:
        target = root / folder / item[field]
        if target.parent != root / folder or target.is_symlink() or not target.is_file() or target.resolve() != target:
            raise ValueError("unsafe asset name")
        digest = sha256_file(target)
        if digest != item["sha256"] or ("size" in item and target.stat().st_size != item["size"]):
            raise ValueError("asset integrity mismatch: " + item[field])
for line in (root / "runtime-requirements.lock").read_text().splitlines():
    name, version = line.split(" --hash=", 1)[0].split("==", 1)
    if importlib.metadata.version(name) != version:
        raise ValueError("inherited runtime version mismatch: " + name)
print("Offline assets and inherited Linux package versions verified")

"""Verify the exact offline build context before installing or copying assets."""
import hashlib
import json
import pathlib
import re
import sys


def sha256_file(filename):
    hash_value = hashlib.sha256()
    with filename.open("rb") as source:
        for block in iter(lambda: source.read(65536), b""):
            hash_value.update(block)
    return hash_value.hexdigest()


def verify_inventory(directory, entries, filename_key="file"):
    names = [item[filename_key] for item in entries]
    if any(not re.fullmatch(r"[A-Za-z0-9_+%~-][A-Za-z0-9._+%~=\-]*", name) for name in names):
        raise ValueError("invalid asset filename")
    if directory.resolve() != directory or not directory.is_dir():
        raise ValueError("unsafe asset directory")
    if len(names) != len(set(names)) or set(names) != {item.name for item in directory.iterdir()}:
        raise ValueError("unexpected asset inventory")
    for item, name in zip(entries, names):
        target = directory / name
        if target.is_symlink() or not target.is_file():
            raise ValueError("unsafe asset file")
        if target.stat().st_size != item["size"] or sha256_file(target) != item["sha256"]:
            raise ValueError(f"asset hash or size mismatch: {name}")


def read_lock(root, name):
    return json.loads((root / f"{name}.lock.json").read_text(encoding="utf-8-sig"))


def verify(root, requirements):
    model = read_lock(root, "model")
    wheels = read_lock(root, "wheel")["files"]
    debs = read_lock(root, "debian")["packages"]
    worker = read_lock(root, "worker")["files"]
    assets = root / "assets"
    groups = {"asr": model["asr"]["files"], "aligner": model["aligner"]["files"],
              "license": model["license"], "wheels": wheels, "debs": debs, "code": worker}
    if assets.resolve() != assets or {item.name for item in assets.iterdir()} != set(groups):
        raise ValueError("unexpected asset groups")
    for folder, entries in groups.items():
        verify_inventory(assets / folder, entries, "filename" if folder == "debs" else "file")

    lines = []
    packages = set()
    for entry in wheels:
        package, version = entry["package"], entry["version"]
        if not re.fullmatch(r"[a-zA-Z0-9_.-]+", package) or not re.fullmatch(r"[a-zA-Z0-9_.+!-]+", version):
            raise ValueError("invalid wheel package/version")
        canonical = re.sub(r"[-_.]+", "-", package.lower())
        if canonical in packages:
            raise ValueError("duplicate wheel package")
        packages.add(canonical)
        lines.append(f"{package}=={version} --hash=sha256:{entry['sha256']}\n")
    with requirements.open("x", encoding="utf-8") as lock:
        lock.writelines(lines)
    print("Verified exact Qwen model, worker, wheel and Debian package inventories")


if __name__ == "__main__":
    verify(pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]))

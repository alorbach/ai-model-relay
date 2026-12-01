import glob, hashlib, os, pathlib, stat
assert not glob.glob("/dev/nvidia*") and not os.path.exists("/dev/dxg") and not glob.glob("/dev/dri/renderD*")
assert "RELAY_ASR_OPERATOR_EVIDENCE_TOKEN" not in os.environ
for name, digest in {"asr.py":"3d3e4bf06247e8bf19b11dd654d4cf8c258353dbbccbacc71b93f5ee7776a2b8","legacy_asr.py":"e9574ed3f5be69d019d3216572047ce8129eb99302c7b45c10db866f49c55879"}.items():
    target = pathlib.Path("/opt/relay") / name
    mode = target.stat()
    assert target.is_file() and not target.is_symlink() and (mode.st_uid, mode.st_gid, stat.S_IMODE(mode.st_mode)) in ((0, 0, 0o444), (0, 0, 0o555))
    content = target.read_bytes()
    assert hashlib.sha256(content).hexdigest() == digest
    compile(content, str(target), "exec")

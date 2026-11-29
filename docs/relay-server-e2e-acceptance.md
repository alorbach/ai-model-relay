# Isolated real-server acceptance

On 2026-11-29 at 22:38 UTC, `scripts/relay-server-e2e-smoke.js` passed against the actual `createServer()` dispatcher on an ephemeral loopback port after lifecycle review fixes. Machine-readable evidence is in `relay-server-e2e-smoke-result.json` (`success: true`). No running relay was contacted or reconfigured.

The test creates its own state file **before importing the server** to prevent legacy-state migration. Uploads and each artifact backend use separate temporary private roots. Pairing and relay settings are in-memory test dependencies; workers are real Docker containers using immutable local images and the production sandbox implementations. This validates server integration, not production pairing persistence or production configuration.

| Path | Result |
| --- | --- |
| HTTP chunked upload / completion | Video and canonical mono 16 kHz PCM WAV completed; foreign owner denied |
| H.264 NVENC | HTTP 202, poll to completion, 77,048-byte MP4 download; SHA-256 matched manifest |
| HEVC NVENC | HTTP 202, poll to completion, 67,043-byte MP4 download; SHA-256 matched manifest |
| CUDA ASR | 12 words, 2 segments; normalized synthetic English reference matched exactly |
| ASR artifacts | JSON 1,268 bytes and SRT 466 bytes; hashes matched; JSON SRT matched separate SRT download |
| Blender CUDA | One 64×64 frame from repository-owned synthetic scene; streamed PNG ZIP 6,313 bytes; hash matched |
| Authentication / owner / replay | Invalid token rejected; second valid test token denied upload, job and artifact access; replay returned same job; ASR payload conflict returned 409 |
| Shared storage budget | Uploads and encode/ASR artifacts charged to one 1 GiB ledger; an incomplete upload reservation left 1 MiB free; both encode and ASR failed with their artifact-quota codes before container creation |
| Source lifetime | Upload deletion succeeded after jobs settled, proving pins were released |
| Cleanup | Server shutdown confirmed, all 7 owned containers absent according to Docker daemon, all Docker CLI children exited, temporary root removed |

The shared-budget test reserves bytes through the HTTP upload API without uploading a large file. Its intentionally incomplete reservation is deleted after testing quota rejection. Published artifacts and small control inputs account for the final 152,818 reserved bytes, then disappear with the isolated temporary root. Blender uses a 64 MiB output reservation in the test settings so its normal 3 GiB reservation does not exceed the deliberately small 1 GiB test budget.

Images used:

- Encode: `sha256:b3b9a063784f3c61a1c101a124bffd4b63a65997a6187c1c507949b773d4c742`
- ASR: `sha256:9050d09204aaab04163b536993e3c185049bd7237c62add51959d1c5e4095904`
- Blender: `sha256:ac1e018f1531f7b6f0c0c78940377b0891fac21c465edf498ebe0fea0e0df93e`

Rerun explicitly, supplying absolute local paths and already validated images:

```powershell
node scripts/relay-server-e2e-smoke.js `
  'C:\Program Files\Docker\Docker\resources\bin\docker.exe' `
  sha256:b3b9a063784f3c61a1c101a124bffd4b63a65997a6187c1c507949b773d4c742 `
  sha256:9050d09204aaab04163b536993e3c185049bd7237c62add51959d1c5e4095904 `
  'D:\git\alorbach\ai-model-relay\asr-provision-smoke.wav' `
  'D:\git\alorbach\ai-model-relay\relay-server-e2e-smoke-result.json' `
  sha256:ac1e018f1531f7b6f0c0c78940377b0891fac21c465edf498ebe0fea0e0df93e
```

The optional last argument enables Blender acceptance. The script does not download images/models, enable a real backend, or exercise cancellation/shutdown under active inference. Existing coordinator cancellation acceptance remains separate. This short synthetic workload does not establish long-running load behavior, VRAM isolation, arbitrary-scene compatibility, or production availability.

The operator harness passes Docker a minimal environment, excluding inherited credentials, proxy settings and Docker connection/configuration overrides. Docker control operations have a 30-second deadline and a further 2-second bounded kill/close wait. A successful kill request alone never counts as process-exit evidence. Cleanup attempts every owned container even when an earlier daemon operation fails, then independently waits for all Docker children. The temporary root is removed only after confirmed server shutdown, daemon-confirmed absence of every owned container, and confirmed child closure. Otherwise the report records cleanup errors and the retained root for supervised recovery.

Run `node test/relay-server-e2e-lifecycle.test.js` for targeted fault tests. They inject daemon list/removal failures, missing child close events after kill, rejected and hanging shutdown, and child-drain failures without accessing Docker or real relay data. Bootstrap is also covered by the outer cleanup scope: VM-based tests inject temporary-root allocation, state-directory creation, state-write and server-import failures while intercepting all filesystem mutations. They verify safe cleanup after allocation and no removal when allocation failed or the candidate root is outside the allowed temporary subtree.

An asynchronous loopback bind error rejects the startup promise and reaches the same shutdown and temporary-root cleanup. A VM regression test exercises that error through the actual entrypoint; additional cases verify listener removal after successful startup and synchronous bind failure.

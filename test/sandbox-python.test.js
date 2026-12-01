'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const candidates = process.env.RELAY_VIDEO_TEST_PYTHON ? [process.env.RELAY_VIDEO_TEST_PYTHON] : [];
if (process.platform === 'win32') {
  const root = path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python');
  try { for (const name of fs.readdirSync(root)) candidates.push(path.join(root, name, 'python.exe')); } catch {}
}
candidates.push('python3', 'python');
const python = candidates.find(candidate => spawnSync(candidate, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)'], { windowsHide: true, timeout: 5000 }).status === 0);
if (!python) throw new Error('Sandbox Python tests require Python 3.8+ or RELAY_VIDEO_TEST_PYTHON');
for (const script of ['remotion-project.test.py', 'remotion-registry.test.py', 'remotion-transfer.test.py', 'render-encode-video-checks.py', '../sandbox/asr/test_asr.py', '../sandbox/asr/test_legacy_asr.py', '../sandbox/asr/whisper-evidence/test_instrument_workers.py', '../sandbox/asr/qwen-diagnostics/test_instrument_workers.py', '../sandbox/asr/provision-whisper-small/test_inventory.py', '../sandbox/asr/provision-whisper-small/test_resolver_provenance.py', '../sandbox/asr/provision-qwen-06b/test_inventory.py', '../sandbox/upscale/test_upscale.py', 'upscale-video-verifier.test.py']) {
  const result = spawnSync(python, ['-B', path.join(__dirname, script)], { windowsHide: true, stdio: 'inherit', timeout: 60000 });
  assert.strictEqual(result.status, 0, `${script} failed`);
}

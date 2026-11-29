'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const candidates = process.env.RELAY_VIDEO_TEST_PYTHON ? [process.env.RELAY_VIDEO_TEST_PYTHON] : [];
if (process.platform === 'win32') {
  const root = path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python');
  try { for (const name of fs.readdirSync(root)) candidates.push(path.join(root, name, 'python.exe')); } catch {}
}
candidates.push('python3', 'python');
const executable = candidates.find(candidate => spawnSync(candidate, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)'], { windowsHide: true, timeout: 5000 }).status === 0);
if (!executable) {
  const message = 'clean-video Python unit tests require Python 3.8+; install it or set RELAY_VIDEO_TEST_PYTHON.';
  if (process.env.CI) {
    console.error(message);
    process.exitCode = 1;
  } else {
    console.log(`SKIP ${message}`);
  }
} else {
  for (const file of ['blender-video-checks.test.py', 'blender-video-scale.test.py']) {
    const result = spawnSync(executable, ['-B', path.join(__dirname, file)], { windowsHide: true, stdio: 'inherit', timeout: 60000 });
    if (result.status !== 0) {
      console.error(`${file} failed${result.error ? `: ${result.error.message}` : ` (exit ${result.status}, signal ${result.signal || 'none'})`}`);
      process.exitCode = 1;
    }
  }
}

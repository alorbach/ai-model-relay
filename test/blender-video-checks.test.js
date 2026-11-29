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
const executable = candidates.find(candidate => spawnSync(candidate, ['--version'], { windowsHide: true, timeout: 5000 }).status === 0);
if (!executable) {
  console.log('SKIP clean-video Python unit tests: install Python 3 or set RELAY_VIDEO_TEST_PYTHON; Docker HTTP verifier E2E remains separately available.');
} else {
  const result = spawnSync(executable, ['-B', path.join(__dirname, 'blender-video-checks.test.py')], { windowsHide: true, stdio: 'inherit', timeout: 10000 });
  if (result.status !== 0) process.exitCode = 1;
}

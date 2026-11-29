'use strict';
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const { validateStreamSettings } = require('../src/render-blender-sandbox');
const base = { upload_id: '00000000-0000-4000-8000-000000000001', input_type: 'project_zip', project_file: 'scene/main.blend' };
assert.strictEqual(validateStreamSettings(base).project_file, base.project_file);
for (const project_file of [undefined, '../a.blend', '/a.blend', 'C:/a.blend', 'a\\b.blend', 'a//b.blend', 'a.py', 'a\0.blend', 'a./b.blend']) {
  assert.strictEqual(validateStreamSettings({ ...base, project_file }), null, String(project_file));
}
assert.strictEqual(validateStreamSettings({ ...base, input_type: 'blend' }), null);
const candidates = process.env.RELAY_VIDEO_TEST_PYTHON ? [process.env.RELAY_VIDEO_TEST_PYTHON] : [];
if (process.platform === 'win32') {
  const root = path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python');
  try { for (const name of fs.readdirSync(root)) candidates.push(path.join(root, name, 'python.exe')); } catch {}
}
candidates.push('python3', 'python');
const python = candidates.find(candidate => spawnSync(candidate, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)'], { windowsHide: true, timeout: 5000 }).status === 0);
if (!python) throw new Error('Project ZIP security tests require Python 3.8+ or RELAY_VIDEO_TEST_PYTHON');
const result = spawnSync(python, ['-B', path.join(__dirname, 'blender-project-archive.test.py')], { windowsHide: true, stdio: 'inherit', timeout: 60000 });
assert.strictEqual(result.status, 0, 'Project ZIP security tests failed');

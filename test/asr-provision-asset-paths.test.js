'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createSafeAssetPaths } = require('../sandbox/asr/provision-whisper-small/asset-paths');
const { download } = require('../sandbox/asr/provision-whisper-small/prepare');
const root = fs.mkdtempSync(path.join(__dirname, 'asr-asset-path-test-'));
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-asset-path-target-'));
const safe = createSafeAssetPaths(root);
const link = path.join(root, 'linked');
const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
function cleanup(directory, parent, prefix) {
  const absolute = path.resolve(directory);
  if (normalize(path.dirname(absolute)) !== normalize(parent) || !path.basename(absolute).startsWith(prefix)) throw Error('Unsafe test cleanup path');
  const check = current => {
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || normalize(fs.realpathSync(current)) !== normalize(current)) throw Error('Reparse in test cleanup');
    if (stat.isDirectory()) for (const name of fs.readdirSync(current)) check(path.join(current, name));
  };
  check(absolute); fs.rmSync(absolute, { recursive: true, force: true });
}
(async () => {
  const originalFetch = global.fetch;
  try {
    safe.ensureDirectory(path.join(root, 'normal', 'nested'));
    await safe.writeFile(path.join(root, 'normal', 'nested', 'file'), 'public');
    assert.throws(() => safe.ensureDirectory(path.join(outside, 'escape')), /escapes/);
    fs.writeFileSync(path.join(outside, 'marker'), 'unchanged');
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => safe.ensureDirectory(path.join(link, 'new-directory')), /symlink|reparse/i);
    await assert.rejects(safe.writeFile(path.join(link, 'marker'), 'overwrite'), /symlink|reparse/i);
    let fetches = 0;
    global.fetch = async () => { fetches++; throw Error('Network must not be reached'); };
    await assert.rejects(download({ file: 'model.bin', sha256: 'a'.repeat(64), size: 1,
      url: 'https://huggingface.co/never-requested' }, link), /symlink|reparse/i);
    assert.strictEqual(fetches, 0);
    assert.strictEqual(fs.readFileSync(path.join(outside, 'marker'), 'utf8'), 'unchanged');
    assert.strictEqual(fs.existsSync(path.join(outside, 'new-directory')), false);
    assert.strictEqual(fs.existsSync(path.join(outside, 'model.bin')), false);
    console.log('ASR provisioner path containment tests passed');
  } finally {
    global.fetch = originalFetch;
    if (fs.existsSync(link)) {
      if (!fs.lstatSync(link).isSymbolicLink() || normalize(fs.realpathSync(link)) !== normalize(outside)) throw Error('Unexpected junction cleanup target');
      fs.unlinkSync(link);
    }
    cleanup(root, __dirname, 'asr-asset-path-test-');
    cleanup(outside, os.tmpdir(), 'asr-asset-path-target-');
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

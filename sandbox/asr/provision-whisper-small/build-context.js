'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const metadata = ['Dockerfile', '.dockerignore', 'verify-assets.py', 'model.lock.json', 'debian.lock.json', 'worker.lock.json', 'runtime-requirements.lock'];
function regular(filename, directory = false) {
  const stat = fs.lstatSync(filename);
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) throw Error('Nonregular build input');
  const canonical = fs.realpathSync(filename), expected = path.resolve(filename);
  if ((process.platform === 'win32' ? canonical.toLowerCase() !== expected.toLowerCase() : canonical !== expected)) throw Error('Reparse/symlink build input');
  return stat;
}
function sha256(filename) {
  const hash = crypto.createHash('sha256'), buffer = Buffer.alloc(65536), descriptor = fs.openSync(filename, 'r');
  try { let count; while ((count = fs.readSync(descriptor, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, count)); }
  finally { fs.closeSync(descriptor); }
  return hash.digest('hex');
}
function inventory(directory, expected) {
  regular(directory, true);
  const actual = fs.readdirSync(directory).sort();
  if (JSON.stringify(actual) !== JSON.stringify([...expected].sort())) throw Error('Unexpected build asset inventory');
}
function verifyAssets(root) {
  regular(root, true);
  for (const file of metadata) regular(path.join(root, file));
  const assets = path.join(root, 'assets');
  inventory(assets, ['.gitignore', 'model', 'debs', 'code']);
  regular(path.join(assets, '.gitignore'));
  const groups = [['model.lock.json', 'files', 'model', 'file'], ['debian.lock.json', 'packages', 'debs', 'filename'], ['worker.lock.json', 'files', 'code', 'file']];
  const files = [];
  for (const [lock, key, folder, name] of groups) {
    const entries = JSON.parse(fs.readFileSync(path.join(root, lock), 'utf8').replace(/^\uFEFF/, ''))[key];
    const expected = entries.map(entry => entry[name]);
    if (new Set(expected).size !== expected.length || expected.some(file => !/^[A-Za-z0-9._+%~=\-]+$/.test(file) || file === '.' || file === '..')) throw Error('Invalid locked filename');
    inventory(path.join(assets, folder), expected);
    for (const entry of entries) {
      const relative = path.join('assets', folder, entry[name]), source = path.join(root, relative);
      const stat = regular(source);
      if ((entry.size !== undefined && stat.size !== entry.size) || sha256(source) !== entry.sha256) throw Error('Build asset hash/size mismatch');
      files.push(relative);
    }
  }
  return [...metadata, ...files];
}
function removeBuildContext(directory) {
  const parent = path.resolve(os.tmpdir()), resolved = path.resolve(directory);
  if (path.dirname(resolved) !== parent || !path.basename(resolved).startsWith('relay-asr-small-build-')) throw Error('Unsafe build context cleanup path');
  fs.rmSync(resolved, { recursive: true, force: true });
}
function createLockedBuildContext(root) {
  const files = verifyAssets(root);
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-asr-small-build-'));
  try {
    for (const relative of files) {
      const destination = path.join(target, relative);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(path.join(root, relative), destination, fs.constants.COPYFILE_EXCL);
    }
    fs.copyFileSync(path.join(root, 'assets', '.gitignore'), path.join(target, 'assets', '.gitignore'), fs.constants.COPYFILE_EXCL);
    verifyAssets(target); // Recheck copied bytes before Docker sees the context.
    return target;
  } catch (error) { removeBuildContext(target); throw error; }
}
module.exports = { verifyAssets, createLockedBuildContext, removeBuildContext };

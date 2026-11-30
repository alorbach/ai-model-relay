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
function sourcePath(root, relative, variantRoot) {
  if (variantRoot && (relative === 'model.lock.json' || path.dirname(relative) === path.join('assets', 'model'))) {
    return path.join(variantRoot, relative);
  }
  return path.join(root, relative);
}
function verifyAssets(root, variantRoot) {
  regular(root, true);
  if (variantRoot) {
    regular(variantRoot, true);
    inventory(path.join(variantRoot, 'assets'), ['model']);
  }
  for (const file of metadata) regular(sourcePath(root, file, variantRoot));
  const assets = path.join(root, 'assets');
  const modelRoot = variantRoot || root;
  regular(assets, true);
  const sharedInventory = ['.gitignore', 'debs', 'code'];
  if (!variantRoot || fs.readdirSync(assets).includes('model')) sharedInventory.push('model');
  inventory(assets, sharedInventory);
  regular(path.join(assets, '.gitignore'));
  const groups = [
    [modelRoot, 'model.lock.json', 'files', 'model', 'file'],
    [root, 'debian.lock.json', 'packages', 'debs', 'filename'],
    [root, 'worker.lock.json', 'files', 'code', 'file'],
  ];
  const files = [];
  for (const [groupRoot, lock, key, folder, name] of groups) {
    const entries = JSON.parse(fs.readFileSync(path.join(groupRoot, lock), 'utf8').replace(/^\uFEFF/, ''))[key];
    const expected = entries.map(entry => entry[name]);
    if (new Set(expected).size !== expected.length || expected.some(file => !/^[A-Za-z0-9._+%~=\-]+$/.test(file) || file === '.' || file === '..')) throw Error('Invalid locked filename');
    inventory(path.join(groupRoot, 'assets', folder), expected);
    for (const entry of entries) {
      const relative = path.join('assets', folder, entry[name]), source = path.join(groupRoot, relative);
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
function createLockedBuildContext(root, variantRoot) {
  const files = verifyAssets(root, variantRoot);
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-asr-small-build-'));
  try {
    for (const relative of files) {
      const destination = path.join(target, relative);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(sourcePath(root, relative, variantRoot), destination, fs.constants.COPYFILE_EXCL);
    }
    fs.copyFileSync(path.join(root, 'assets', '.gitignore'), path.join(target, 'assets', '.gitignore'), fs.constants.COPYFILE_EXCL);
    verifyAssets(target); // Recheck copied bytes before Docker sees the context.
    return target;
  } catch (error) { removeBuildContext(target); throw error; }
}
module.exports = { verifyAssets, createLockedBuildContext, removeBuildContext };

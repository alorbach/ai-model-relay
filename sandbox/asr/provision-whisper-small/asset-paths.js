'use strict';
const fs = require('fs');
const path = require('path');

function createSafeAssetPaths(anchor) {
  const root = path.resolve(anchor);
  const normalized = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  function assertPath(filename, type = 'file', allowMissing = false) {
    const target = path.resolve(filename), relative = path.relative(root, target);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw Error('Asset path escapes workspace');
    const parsed = path.parse(target);
    let current = parsed.root;
    const segments = target.slice(parsed.root.length).split(path.sep).filter(Boolean);
    for (let index = -1; index < segments.length; index++) {
      if (index >= 0) current = path.join(current, segments[index]);
      let stat;
      try { stat = fs.lstatSync(current); }
      catch (error) { if (allowMissing && error.code === 'ENOENT') return target; throw error; }
      const final = index === segments.length - 1;
      if (stat.isSymbolicLink() || normalized(fs.realpathSync(current)) !== normalized(current)) throw Error('Asset symlink/reparse ancestor rejected');
      if (final ? (type === 'directory' ? !stat.isDirectory() : !stat.isFile()) : !stat.isDirectory()) throw Error('Nonregular asset path');
    }
    return target;
  }
  function ensureDirectory(directory) {
    assertPath(directory, 'directory', true);
    fs.mkdirSync(directory, { recursive: true });
    return assertPath(directory, 'directory');
  }
  async function writeFile(filename, data) {
    assertPath(filename, 'file', true);
    await fs.promises.writeFile(filename, data);
    assertPath(filename);
  }
  async function copyFile(source, destination) {
    assertPath(source);
    assertPath(destination, 'file', true);
    await fs.promises.copyFile(source, destination);
    assertPath(destination);
  }
  return { assertPath, ensureDirectory, writeFile, copyFile };
}
module.exports = { createSafeAssetPaths };

'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { verifyAssets, createLockedBuildContext, removeBuildContext } = require('../sandbox/asr/provision-whisper-small/build-context');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-inventory-test-'));
let fresh, outside;
const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
function cleanOwnRoot(root, prefix) {
  if (!root || !fs.existsSync(root)) return;
  const resolved = path.resolve(root);
  if (normalize(path.dirname(resolved)) !== normalize(os.tmpdir()) || !path.basename(resolved).startsWith(prefix)) throw Error('Unsafe test cleanup target');
  const check = current => {
    const stat = fs.lstatSync(current);
    const relative = path.relative(resolved, path.resolve(current));
    if (stat.isSymbolicLink() || normalize(fs.realpathSync(current)) !== normalize(current) || relative.startsWith('..') || path.isAbsolute(relative)) throw Error('Reparse/outside path in test cleanup');
    if (stat.isDirectory()) for (const name of fs.readdirSync(current)) check(path.join(current, name));
  };
  check(resolved);
  fs.rmSync(resolved, { recursive: true, force: true });
}
try {
for (const file of ['Dockerfile', '.dockerignore', 'verify-assets.py', 'runtime-requirements.lock']) fs.writeFileSync(path.join(directory, file), 'fixture');
fs.mkdirSync(path.join(directory, 'assets')); fs.writeFileSync(path.join(directory, 'assets', '.gitignore'), '*');
for (const [lock, key, folder, field, file] of [['model.lock.json', 'files', 'model', 'file', 'model.bin'], ['debian.lock.json', 'packages', 'debs', 'filename', 'safe.deb'], ['worker.lock.json', 'files', 'code', 'file', 'worker.py']]) {
  fs.mkdirSync(path.join(directory, 'assets', folder));
  fs.writeFileSync(path.join(directory, 'assets', folder, file), 'fixture');
  fs.writeFileSync(path.join(directory, lock), JSON.stringify({ [key]: [{ [field]: file, size: 7, sha256: crypto.createHash('sha256').update('fixture').digest('hex') }] }));
}
assert(verifyAssets(directory).length > 0);
fresh = createLockedBuildContext(directory);
assert.notStrictEqual(fresh, directory);
assert(verifyAssets(fresh).length > 0);
// Later edits to the mutable source tree cannot change build-context evidence.
const frozenDockerfile = fs.readFileSync(path.join(fresh, 'Dockerfile'));
fs.writeFileSync(path.join(directory, 'Dockerfile'), 'later root edit');
assert.deepStrictEqual(fs.readFileSync(path.join(fresh, 'Dockerfile')), frozenDockerfile);
removeBuildContext(fresh);
fresh = undefined;
for (const [folder, file] of [['debs', 'injected.deb'], ['model', 'injected.bin'], ['code', 'injected.py']]) {
  const extra = path.join(directory, 'assets', folder, file);
  fs.writeFileSync(extra, 'must never execute');
  assert.throws(() => verifyAssets(directory), /inventory/);
  assert.throws(() => createLockedBuildContext(directory), /inventory/);
  fs.unlinkSync(extra);
}
const model = path.join(directory, 'assets', 'model');
fs.unlinkSync(path.join(model, 'model.bin')); fs.rmdirSync(model);
outside = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-inventory-target-'));
fs.writeFileSync(path.join(outside, 'model.bin'), 'fixture');
fs.symlinkSync(outside, model, process.platform === 'win32' ? 'junction' : 'dir');
assert.throws(() => verifyAssets(directory), /Nonregular|Reparse/);
console.log('ASR provisioning exact-inventory tests passed');
} finally {
  if (fresh) removeBuildContext(fresh);
  const link = path.join(directory, 'assets', 'model');
  if (fs.existsSync(link) && fs.lstatSync(link).isSymbolicLink()) {
    if (!outside || normalize(fs.realpathSync(link)) !== normalize(outside)) throw Error('Unexpected test junction target');
    fs.unlinkSync(link); // Remove only this link, never recurse through its target.
  }
  cleanOwnRoot(directory, 'asr-inventory-test-');
  cleanOwnRoot(outside, 'asr-inventory-target-');
}

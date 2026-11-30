'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { snapshotBuildSources } = require('../sandbox/asr/provision-whisper-small/build-source-snapshot');
const parent = path.resolve(os.tmpdir());
const directory = fs.mkdtempSync(path.join(parent, 'asr-source-snapshot-test-'));
try {
  const root = path.join(directory, 'source'), context = path.join(directory, 'context');
  fs.mkdirSync(root); fs.mkdirSync(context);
  for (const file of ['Dockerfile', '.dockerignore', 'verify-assets.py', 'model.lock.json', 'debian.lock.json', 'worker.lock.json', 'runtime-requirements.lock']) {
    fs.writeFileSync(path.join(context, file), `frozen ${file}`);
    fs.writeFileSync(path.join(root, file), `mutable ${file}`);
  }
  for (const file of ['build.js', 'build-context.js', 'build-source-snapshot.js', 'resolve-debian.py']) fs.writeFileSync(path.join(root, file), `tooling ${file}`);
  const hashes = snapshotBuildSources(root, context);
  assert.strictEqual(hashes['.dockerignore'], crypto.createHash('sha256').update('frozen .dockerignore').digest('hex'));
  fs.writeFileSync(path.join(root, '.dockerignore'), 'later root mutation');
  fs.writeFileSync(path.join(context, '.dockerignore'), 'later context mutation');
  assert.strictEqual(hashes['.dockerignore'], crypto.createHash('sha256').update('frozen .dockerignore').digest('hex'));
  assert(Object.isFrozen(hashes));
  console.log('ASR build source snapshot tests passed');
} finally {
  const normalized = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  if (normalized(path.dirname(directory)) !== normalized(parent) || !path.basename(directory).startsWith('asr-source-snapshot-test-')) throw Error('Unsafe snapshot test cleanup');
  const check = filename => {
    const stat = fs.lstatSync(filename);
    if (stat.isSymbolicLink() || normalized(fs.realpathSync(filename)) !== normalized(filename)) throw Error('Reparse in snapshot test cleanup');
    if (stat.isDirectory()) for (const child of fs.readdirSync(filename)) check(path.join(filename, child));
  };
  check(directory); fs.rmSync(directory, { recursive: true, force: true });
}

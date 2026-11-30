'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createSafeAssetPaths } = require('../provision-whisper-small/asset-paths');
const { sha256, validateEntry, verifyFile } = require('./prepare');

const metadata = ['Dockerfile', '.dockerignore', 'model.lock.json', 'wheel.lock.json', 'worker.lock.json', 'verify-assets.py'];
const debianLockSha = '9273dba83ee5d3787b5595bd225e6792988d9399f93c0ee601835fb3dcd4588d';
const prefix = 'relay-asr-qwen-build-';
const metadataMaxBytes = 256 * 1024;

function checkedMetadata(safe, filename) {
  const source = safe.assertPath(filename);
  if (fs.lstatSync(source).size > metadataMaxBytes) throw Error('Qwen build metadata size limit');
  return source;
}

function assertAssetBudget(groups, maximum) {
  let bytes = 0;
  for (const entries of Object.values(groups)) {
    for (const entry of entries) {
      validateEntry(entry);
      if (entry.size > maximum - bytes) throw Error('Qwen build-context size budget exceeded');
      bytes += entry.size;
    }
  }
  return bytes;
}

function combineModelLocks(paired, variant) {
  return JSON.stringify({ ...JSON.parse(paired), asr: JSON.parse(variant) }, null, 2) + '\n';
}

function verifyInventory(safe, directory, expected) {
  const actual = fs.readdirSync(safe.assertPath(directory, 'directory')).sort();
  if (JSON.stringify(actual) !== JSON.stringify([...expected].sort())) throw Error('Unexpected Qwen asset inventory');
}

async function copyGroup({ source, destination, entries, sourceSafe, targetSafe }) {
  const seen = new Set();
  for (const entry of entries) {
    validateEntry(entry);
    const key = entry.file.toLowerCase();
    if (seen.has(key)) throw Error('Duplicate locked filename');
    seen.add(key);
  }
  verifyInventory(sourceSafe, source, entries.map(entry => entry.file));
  targetSafe.ensureDirectory(destination);
  for (const entry of entries) {
    const src = sourceSafe.assertPath(path.join(source, entry.file));
    const dest = targetSafe.assertPath(path.join(destination, entry.file), 'file', true);
    if (fs.lstatSync(src).size !== entry.size) throw Error(`Asset size mismatch: ${entry.file}`);
    await fs.promises.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
    await verifyFile(dest, entry, targetSafe);
  }
}

function setupContext() {
  const temp = path.resolve(os.tmpdir());
  createSafeAssetPaths(temp).assertPath(temp, 'directory');
  return fs.mkdtempSync(path.join(temp, prefix));
}

function cleanupContext(directory) {
  const temp = path.resolve(os.tmpdir());
  const candidate = path.resolve(directory);
  if (path.dirname(candidate) !== temp || !/^relay-asr-qwen-build-[a-zA-Z0-9]+$/.test(path.basename(candidate))) throw Error('Unsafe Qwen context cleanup target');
  createSafeAssetPaths(temp).assertPath(candidate, 'directory');
  fs.rmSync(candidate, { recursive: true, force: true });
}

async function createContext(root, repository, debianRoot) {
  const sourceSafe = createSafeAssetPaths(repository);
  const directory = setupContext();
  const targetSafe = createSafeAssetPaths(directory);
  try {
    for (const file of metadata) {
      await fs.promises.copyFile(checkedMetadata(sourceSafe, path.join(root, file)), path.join(directory, file), fs.constants.COPYFILE_EXCL);
    }
    const debianLock = path.join(directory, 'debian.lock.json');
    const debianSource = fs.readFileSync(checkedMetadata(sourceSafe, path.join(debianRoot, 'debian.lock.json')), 'utf8').replace(/\r\n/g, '\n');
    fs.writeFileSync(targetSafe.assertPath(debianLock, 'file', true), debianSource, { flag: 'wx' });
    if (await sha256(debianLock) !== debianLockSha) throw Error('Shared Debian lock changed');

    const read = name => JSON.parse(fs.readFileSync(targetSafe.assertPath(path.join(directory, `${name}.lock.json`)), 'utf8').replace(/^\uFEFF/, ''));
    const model = read('model'), wheels = read('wheel'), workers = read('worker'), debian = read('debian');
    const assets = path.join(root, 'assets');
    verifyInventory(sourceSafe, assets, ['.gitignore', 'asr', 'aligner', 'license', 'wheels']);
    sourceSafe.assertPath(path.join(assets, '.gitignore'));
    const groups = {
      asr: model.asr.files,
      aligner: model.aligner.files,
      license: model.license,
      wheels: wheels.files,
      debs: debian.packages.map(entry => ({ ...entry, file: entry.filename })),
    };
    assertAssetBudget({ ...groups, code: workers.files }, 4 * 1024 ** 3);
    for (const [name, entries] of Object.entries(groups)) {
      const source = name === 'debs' ? path.join(debianRoot, 'assets', name) : path.join(assets, name);
      await copyGroup({ source, destination: path.join(directory, 'assets', name), entries, sourceSafe, targetSafe });
    }
    const code = targetSafe.ensureDirectory(path.join(directory, 'assets', 'code'));
    const workerSources = { 'legacy_asr.py': 'sandbox/asr/legacy_asr.py', 'asr-qwen-runner.py': 'src/asr-qwen-runner.py' };
    if (workers.files.length !== Object.keys(workerSources).length || new Set(workers.files.map(entry => entry.file)).size !== workers.files.length) throw Error('Unexpected worker inventory');
    for (const entry of workers.files) {
      validateEntry(entry);
      if (!Object.hasOwn(workerSources, entry.file) || entry.source !== workerSources[entry.file]) throw Error('Unexpected worker source');
      const source = checkedMetadata(sourceSafe, path.join(repository, entry.source));
      const input = fs.readFileSync(source, 'utf8').replace(/\r\n/g, '\n');
      const target = path.join(code, entry.file);
      fs.writeFileSync(targetSafe.assertPath(target, 'file', true), input, { flag: 'wx' });
      await verifyFile(target, entry, targetSafe);
    }
    const hashPairs = await Promise.all([...metadata, 'debian.lock.json'].map(async name => [name, await sha256(path.join(directory, name))]));
    return { directory, hashes: Object.fromEntries(hashPairs) };
  } catch (error) {
    cleanupContext(directory);
    throw error;
  }
}

module.exports = { createContext, cleanupContext, verifyInventory, setupContext, checkedMetadata, assertAssetBudget, combineModelLocks, copyGroup };

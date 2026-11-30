'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createSafeAssetPaths } = require('../provision-whisper-small/asset-paths');

const safe = createSafeAssetPaths(path.resolve(__dirname, '../../..'));
const assetRoot = path.join(__dirname, 'assets');
const allowedHosts = new Set(['huggingface.co', 'cas-bridge.xethub.hf.co', 'cdn-lfs.huggingface.co',
  'cdn-lfs-us-1.huggingface.co', 'cdn-lfs-eu-1.huggingface.co', 'us.aws.cdn.hf.co', 'www.apache.org', 'files.pythonhosted.org']);
const maxDownloadBytes = 4 * 1024 ** 3;

function validFilename(file) {
  return typeof file === 'string' && /^[A-Za-z0-9_+%~-][A-Za-z0-9._+%~=\-]*$/.test(file);
}

function validateEntry(entry) {
  if (!validFilename(entry.file) || !/^[a-f0-9]{64}$/.test(entry.sha256) ||
      !Number.isSafeInteger(entry.size) || entry.size <= 0) throw Error('Invalid locked asset');
}

function readJson(filename) {
  return JSON.parse(fs.readFileSync(safe.assertPath(filename), 'utf8').replace(/^\uFEFF/, ''));
}

async function sha256(filename) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

async function verifyFile(filename, entry, paths = safe) {
  const stat = fs.lstatSync(paths.assertPath(filename));
  if (stat.size !== entry.size || await sha256(filename) !== entry.sha256) throw Error(`Asset mismatch: ${entry.file}`);
}

async function retrieve(url, signal) {
  for (let redirect = 0; redirect < 6; redirect++) {
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !allowedHosts.has(url.hostname)) throw Error('Unapproved asset endpoint');
    const response = await fetch(url, { redirect: 'manual', signal, headers: { 'accept-encoding': 'identity' } });
    const location = response.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) return response;
    if (response.body) await response.body.cancel();
    url = new URL(location, url);
  }
  throw Error('Asset redirect limit');
}

async function download(entry, directory, signal) {
  validateEntry(entry);
  const filename = path.join(directory, entry.file);
  safe.assertPath(filename, 'file', true);
  if (fs.existsSync(filename)) return verifyFile(filename, entry);

  const temporary = `${filename}.${randomUUID()}.partial`;
  let count = 0;
  let ownsPartial = false;
  const hash = createHash('sha256');
  try {
    const response = await retrieve(new URL(entry.url), AbortSignal.any([signal, AbortSignal.timeout(900000)]));
    if (!response.ok || !response.body) {
      if (response.body) await response.body.cancel();
      throw Error(`HTTP ${response.status}`);
    }
    const bound = new Transform({ transform(chunk, _encoding, callback) {
      count += chunk.length;
      if (count > entry.size) return callback(Error('Asset size limit'));
      hash.update(chunk);
      callback(null, chunk);
    } });
    const output = fs.createWriteStream(safe.assertPath(temporary, 'file', true), { flags: 'wx' });
    output.once('open', () => { ownsPartial = true; });
    await pipeline(Readable.fromWeb(response.body), bound, output, { signal });
    if (count !== entry.size || hash.digest('hex') !== entry.sha256) throw Error('Asset integrity check failed');
    await fs.promises.copyFile(safe.assertPath(temporary), safe.assertPath(filename, 'file', true), fs.constants.COPYFILE_EXCL);
  } catch (error) {
    // Server redirects may contain signed URLs. Emit only controlled diagnostics.
    const reason = /^HTTP \d+$/.test(error.message) ? error.message : error.code || error.name;
    throw Error(`Download failed for ${entry.file} (${reason})`);
  } finally {
    if (ownsPartial) await fs.promises.unlink(safe.assertPath(temporary));
  }
}

async function stageAssets(groups, root, budget) {
  const entries = [];
  for (const [group, assets] of Object.entries(groups)) {
    const seen = new Set();
    for (const asset of assets) {
      validateEntry(asset);
      const key = asset.file.toLowerCase();
      if (seen.has(key)) throw Error('Duplicate locked asset');
      seen.add(key);
      entries.push([asset, group]);
    }
  }
  const bytes = entries.reduce((sum, [entry]) => sum + entry.size, 0);
  if (bytes > budget) throw Error('Qwen staging budget exceeded');
  entries.sort(([left], [right]) => right.size - left.size);
  const folders = Object.fromEntries(Object.keys(groups).map(group => [group, safe.ensureDirectory(path.join(root, group))]));
  console.log(`Checking ${entries.length} pinned files (${bytes} bytes)`);
  const controller = new AbortController();
  let next = 0, complete = 0, failure;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (!controller.signal.aborted && next < entries.length) {
      const [entry, group] = entries[next++];
      try {
        await download(entry, folders[group], controller.signal);
        complete++;
        if (entry.size > 1024 ** 3) console.log(`Verified ${group}/${entry.file}`);
      } catch (error) {
        failure ||= error;
        controller.abort();
      }
    }
  }));
  if (failure) throw failure;
  console.log(`Verified ${complete}/${entries.length} pinned files`);
  return { files: complete, bytes };
}

async function main() {
  const args = process.argv.slice(2);
  const large = args.length === 1 && args[0] === 'model-17b';
  if (args.length && !large) throw Error('Expected no argument or model-17b');
  const modelPath = path.join(__dirname, large ? 'model-17b.lock.json' : 'model.lock.json');
  const model = readJson(modelPath);
  const locks = { model_lock_sha256: await sha256(modelPath) };
  let result;
  if (large) {
    result = await stageAssets({ asr: model.files }, path.join(__dirname, 'assets-17b'), 5 * 1024 ** 3);
  } else {
    const wheelPath = path.join(__dirname, 'wheel.lock.json');
    const wheel = readJson(wheelPath);
    locks.wheel_lock_sha256 = await sha256(wheelPath);
    result = await stageAssets({ asr: model.asr.files, aligner: model.aligner.files, license: model.license, wheels: wheel.files }, assetRoot, maxDownloadBytes);
  }
  const receipt = path.join(__dirname, large ? 'download-17b.receipt.json' : 'download.receipt.json');
  await safe.writeFile(receipt, JSON.stringify({ ...result, ...locks }, null, 2) + '\n');
}

module.exports = { readJson, sha256, validFilename, validateEntry, verifyFile };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });

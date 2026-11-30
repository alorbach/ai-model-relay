'use strict';
// Explicit online preparation only; the Docker build consumes these bytes offline.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const root = __dirname;
const { createSafeAssetPaths } = require('./asset-paths');
const safe = createSafeAssetPaths(path.resolve(root, '..', '..', '..'));
const digest = async filename => {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
};
async function download(entry, directory) {
  const file = entry.file || entry.filename;
  if (!/^[A-Za-z0-9._+%~=\-]+$/.test(file) || file === '..' || !/^[a-f0-9]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.size) || entry.size <= 0) throw Error('invalid download manifest');
  const source = new URL(entry.url);
  if (source.protocol !== 'https:' || !['huggingface.co', 'deb.debian.org'].includes(source.hostname)) throw Error('unapproved source');
  safe.ensureDirectory(directory);
  const target = path.join(directory, file);
  safe.assertPath(target, 'file', true);
  if (fs.existsSync(target)) {
    if ((await fsp.stat(target)).size !== entry.size || await digest(target) !== entry.sha256) throw Error(`existing_asset_mismatch ${file}`);
    return;
  }
  const temporary = `${target}.${process.pid}.partial`;
  safe.assertPath(temporary, 'file', true);
  let count = 0;
  const hash = crypto.createHash('sha256');
  try {
    const response = await fetch(source, { signal: AbortSignal.timeout(600000) });
    if (!response.ok || !response.body) throw Error('http');
    const bound = new Transform({ transform(chunk, encoding, callback) {
      count += chunk.length;
      if (count > entry.size) return callback(Error('size_limit'));
      hash.update(chunk); callback(null, chunk);
    } });
    safe.assertPath(temporary, 'file', true);
    await pipeline(Readable.fromWeb(response.body), bound, fs.createWriteStream(temporary, { flags: 'wx' }));
    if (count !== entry.size || hash.digest('hex') !== entry.sha256) throw Error('integrity');
    safe.assertPath(temporary); safe.assertPath(target, 'file', true);
    await fsp.rename(temporary, target);
  } catch {
    try { safe.assertPath(temporary); await fsp.unlink(temporary); } catch {}
    throw Error(`download_failed ${file}`);
  }
}
async function main() {
  safe.assertPath(root, 'directory');
  safe.assertPath(path.join(root, 'model.lock.json'));
  safe.assertPath(path.join(root, 'debian.lock.json'));
  const model = JSON.parse(await fsp.readFile(path.join(root, 'model.lock.json'), 'utf8'));
  const debian = JSON.parse((await fsp.readFile(path.join(root, 'debian.lock.json'), 'utf8')).replace(/^\uFEFF/, ''));
  const entries = [...model.files.map(entry => [entry, 'model']), ...debian.packages.map(entry => [entry, 'debs'])];
  const total = entries.reduce((sum, [entry]) => sum + entry.size, 0);
  if (total > 700 * 1024 ** 2) throw Error('download_budget_exceeded');
  for (const folder of ['model', 'debs', 'code']) safe.ensureDirectory(path.join(root, 'assets', folder));
  console.log(`Pinned download budget: ${entries.length} files, ${total} bytes`);
  let next = 0, complete = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < entries.length) {
      const [entry, directory] = entries[next++];
      await download(entry, path.join(root, 'assets', directory));
      complete++;
      if (complete % 20 === 0 || complete === entries.length) console.log(`Verified ${complete}/${entries.length}`);
    }
  }));
  const receipt = { files: entries.length, bytes: total,
    model_lock_sha256: await digest(path.join(root, 'model.lock.json')),
    debian_lock_sha256: await digest(path.join(root, 'debian.lock.json')) };
  await safe.writeFile(path.join(root, 'download.receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  safe.ensureDirectory(path.join(root, 'assets', 'code'));
  const repository = path.resolve(root, '..', '..', '..');
  const code = [];
  for (const [source, file] of [['sandbox/asr/asr.py', 'asr.py'], ['sandbox/asr/legacy_asr.py', 'legacy_asr.py'], ['src/asr-qwen-runner.py', 'asr-qwen-runner.py']]) {
    const target = path.join(root, 'assets', 'code', file);
    await safe.copyFile(path.join(repository, source), target);
    code.push({ file, sha256: await digest(target), source });
  }
  await safe.writeFile(path.join(root, 'worker.lock.json'), JSON.stringify({ files: code }, null, 2) + '\n');
  await safe.copyFile(path.join(repository, 'asr-provision-image-requirements.lock'), path.join(root, 'runtime-requirements.lock'));
  console.log('All offline assets verified; no runtime evidence has been granted.');
}
module.exports = { download };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });

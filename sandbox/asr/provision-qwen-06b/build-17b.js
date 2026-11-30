'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { cli, inspect, docker } = require('./build');
const { assertAssetBudget, checkedMetadata, cleanupContext, combineModelLocks, copyGroup, setupContext, verifyInventory } = require('./build-context');
const { sha256 } = require('./prepare');
const { createSafeAssetPaths } = require('../provision-whisper-small/asset-paths');

const root = __dirname;
const repository = path.resolve(root, '../../..');
const safe = createSafeAssetPaths(repository);
const sharedTag = 'relay-asr-legacy:qwen-aligner-06b-locked-20261130';
const outputTag = 'relay-asr-legacy:qwen-asr-17b-locked-20261130';
const revision = '7278e1e70fe206f11671096ffdd38061171dd6e5';
const hash = source => createHash('sha256').update(source).digest('hex');

async function main() {
  if (!path.isAbsolute(docker)) throw Error('Docker executable must be an absolute path');
  const baseReceiptPath = checkedMetadata(safe, path.join(root, 'image.receipt.json'));
  const baseSource = fs.readFileSync(baseReceiptPath, 'utf8');
  const baseReceipt = JSON.parse(baseSource);
  const pinned = baseReceipt.images.find(image => image.tag === sharedTag && image.provider === 'qwen-aligner');
  const base = inspect(sharedTag);
  if (baseReceipt.base_layers_verified !== true || baseReceipt.runtime_layers_shared !== true ||
      !/^sha256:[a-f0-9]{64}$/.test(pinned?.image_id) || base.Id !== pinned.image_id ||
      base.Os !== 'linux' || base.Architecture !== 'amd64' || !base.RootFS.Layers.length) throw Error('Pinned shared Qwen runtime mismatch');

  const pairedSource = fs.readFileSync(checkedMetadata(safe, path.join(root, 'model.lock.json')));
  const variantSource = fs.readFileSync(checkedMetadata(safe, path.join(root, 'model-17b.lock.json')));
  const variantLock = JSON.parse(variantSource);
  const pairedHash = hash(pairedSource), variantHash = hash(variantSource);
  if (baseReceipt.context_sha256['model.lock.json'] !== pairedHash || variantLock.repo !== 'Qwen/Qwen3-ASR-1.7B' ||
      variantLock.revision !== revision || variantLock.license !== 'apache-2.0') throw Error('Qwen model lock identity mismatch');
  const assetBytes = assertAssetBudget({ asr: variantLock.files }, 5 * 1024 ** 3);
  const assets = path.join(root, 'assets-17b');
  verifyInventory(safe, assets, ['.gitignore', 'asr']);
  safe.assertPath(path.join(assets, '.gitignore'));

  const directory = setupContext();
  const targetSafe = createSafeAssetPaths(directory);
  let receipt;
  try {
    for (const [source, target] of [['Dockerfile.17b', 'Dockerfile'], ['.dockerignore', '.dockerignore']]) {
      fs.copyFileSync(checkedMetadata(safe, path.join(root, source)), path.join(directory, target), fs.constants.COPYFILE_EXCL);
    }
    const modelFile = path.join(directory, 'model.lock.json');
    fs.writeFileSync(modelFile, combineModelLocks(pairedSource, variantSource), { flag: 'wx' });
    await copyGroup({ source: path.join(assets, 'asr'), destination: path.join(directory, 'assets', 'asr'),
      entries: variantLock.files, sourceSafe: safe, targetSafe });
    const files = ['Dockerfile', '.dockerignore', 'model.lock.json'];
    const contextHashes = Object.fromEntries(await Promise.all(files.map(async name => [name, await sha256(path.join(directory, name))])));
    const hostSources = [__filename, require.resolve('./build'), require.resolve('./build-context'), require.resolve('./prepare'), require.resolve('../provision-whisper-small/asset-paths')];
    const hostHashes = Object.fromEntries(await Promise.all(hostSources.map(async file => [
      path.relative(repository, file).split(path.sep).join('/'), await sha256(checkedMetadata(safe, file)),
    ])));

    if (inspect(sharedTag).Id !== base.Id) throw Error('Shared Qwen runtime changed before build');
    console.log('Building Qwen3-ASR-1.7B with networking disabled');
    const build = cli(['build', '--builder', 'default', '--platform', 'linux/amd64', '--network', 'none', '--pull=false', '--progress', 'plain',
      '--build-arg', `QWEN_SHARED_IMAGE=${sharedTag}`, '--tag', outputTag, '--file', path.join(directory, 'Dockerfile'), directory], 30 * 60 * 1000);
    await safe.writeFile(path.join(root, 'build-17b.log'), String(build.stdout || '') + String(build.stderr || ''));
    if (build.error || build.status !== 0) throw Error('Offline Qwen3-ASR-1.7B build failed; see build-17b.log');
    const image = inspect(outputTag);
    if (inspect(sharedTag).Id !== base.Id || image.RootFS.Layers.length <= base.RootFS.Layers.length ||
        !base.RootFS.Layers.every((layer, index) => image.RootFS.Layers[index] === layer)) throw Error('Qwen runtime ancestry mismatch');
    if (image.Os !== 'linux' || image.Architecture !== 'amd64' || image.Config.User !== '10001:10001' ||
        JSON.stringify(image.Config.Entrypoint) !== JSON.stringify(['/usr/bin/python3', '/opt/relay/legacy_asr.py'])) throw Error('Unexpected output image configuration');
    receipt = { provider: 'qwen-asr', repository: variantLock.repo, revision, image_id: image.Id, tag: outputTag,
      size_bytes: image.Size, added_size_bytes: image.Size - base.Size, os: image.Os, architecture: image.Architecture,
      shared_image_id: base.Id, shared_layers_verified: true,
      shared_image_receipt_sha256: hash(baseSource),
      asset_bytes: assetBytes, variant_lock_sha256: variantHash, context_sha256: contextHashes, host_sha256: hostHashes,
      gpu_tested: false, runtime_evidence_granted: false };
  } finally {
    cleanupContext(directory);
  }
  await safe.writeFile(path.join(root, 'image-17b.receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  console.log(JSON.stringify(receipt, null, 2));
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });

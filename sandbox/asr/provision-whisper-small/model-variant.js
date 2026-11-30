'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createSafeAssetPaths } = require('./asset-paths');

const root = __dirname;
const safe = createSafeAssetPaths(path.resolve(root, '..', '..', '..'));
const models = {
  'whisper-medium': {
    repository: 'Systran/faster-whisper-medium',
    revision: '08e178d48790749d25932bbc082711ddcfdfbc4f',
    license: 'mit', memoryGiB: 5,
    files: ['README.md', 'config.json', 'model.bin', 'tokenizer.json', 'vocabulary.txt'],
  },
  'whisper-large-v3': {
    repository: 'ctranslate2-4you/whisper-large-v3-ct2-float16',
    revision: '412f4590f574d744e61ea4c54579f217f0c60a10',
    license: 'apache-2.0', memoryGiB: 8,
    files: ['README.md', 'config.json', 'model.bin', 'preprocessor_config.json', 'tokenizer.json', 'vocabulary.json'],
  },
};

function selectVariant(args) {
  if (!args.length) return undefined;
  const [id] = args;
  if (args.length !== 1 || !Object.hasOwn(models, id)) throw Error('Expected whisper-medium or whisper-large-v3');
  const expected = models[id];
  const directory = path.join(root, 'variants', id);
  const lockFile = safe.assertPath(path.join(directory, 'model.lock.json'));
  const bytes = fs.readFileSync(lockFile);
  const lock = JSON.parse(bytes);
  if (lock.repository !== expected.repository || lock.revision !== expected.revision || lock.license !== expected.license ||
      JSON.stringify(lock.files.map(item => item.file).sort()) !== JSON.stringify(expected.files)) throw Error('Unexpected model lock identity or inventory');
  for (const entry of lock.files) {
    const origin = `https://huggingface.co/${lock.repository}/resolve/${lock.revision}/${entry.file}`;
    if (entry.url !== origin || !Number.isSafeInteger(entry.size) || entry.size <= 0 || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      throw Error('Invalid pinned model asset');
    }
  }
  const size = lock.files.reduce((sum, item) => sum + item.size, 0);
  if (size !== lock.total_bytes || size > 3 * 1024 ** 3) throw Error('Invalid model download budget');
  return { id, directory, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    tag: `relay-asr-legacy:${id}-locked-20261130`, memoryGiB: expected.memoryGiB, lock };
}

module.exports = { selectVariant };

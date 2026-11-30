'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { combineModelLocks } = require('../sandbox/asr/provision-qwen-06b/build-context');
const { selectCpuImages } = require('../sandbox/asr/provision-qwen-06b/verify-cpu');

const hash = source => createHash('sha256').update(source).digest('hex');
const serialize = lock => Buffer.from(JSON.stringify(lock, null, 2) + '\n');
const role = name => ({ repo: `Qwen/${name}`, revision: 'pinned', files: [{ file: 'model.safetensors', sha256: 'a'.repeat(64) }] });
const paired = { asr: role('asr-06b'), aligner: role('aligner'), license: [] };
const variant = role('asr-17b');
const pairedSource = serialize(paired), variantSource = serialize(variant);
const variantContextSha = hash(combineModelLocks(pairedSource, variantSource));
const receipt = {
  context_sha256: { 'model.lock.json': hash(pairedSource) }, runtime_layers_shared: true,
  images: [{ provider: 'qwen-asr', image_id: 'asr' }, { provider: 'qwen-aligner', image_id: 'aligner' }],
};
const largeReceipt = {
  context_sha256: { 'model.lock.json': variantContextSha }, variant_lock_sha256: hash(variantSource),
  shared_layers_verified: true, provider: 'qwen-asr', image_id: 'large', repository: variant.repo, revision: variant.revision,
};
assert.equal(selectCpuImages(receipt, pairedSource)[1].expectedModel.repository, paired.aligner.repo);
assert.deepEqual(selectCpuImages(largeReceipt, pairedSource, variantSource)[0].expectedModel,
  { repository: variant.repo, revision: variant.revision, sha256: variantContextSha });

paired.aligner.files[0].sha256 = 'b'.repeat(64);
assert.throws(() => selectCpuImages(receipt, serialize(paired)), /current model lock/);
assert.throws(() => selectCpuImages(largeReceipt, serialize(paired), variantSource), /current model lock/);
variant.files[0].sha256 = 'b'.repeat(64);
assert.throws(() => selectCpuImages(largeReceipt, pairedSource, serialize(variant)), /current model lock/);
// Combined JSON would be the same after parsing, so this requires the standalone lock byte hash too.
assert.throws(() => selectCpuImages(largeReceipt, pairedSource, Buffer.from(JSON.stringify(role('asr-17b')))), /current model lock/);
console.log('Qwen CPU evidence rejects a stale model or aligner lock');

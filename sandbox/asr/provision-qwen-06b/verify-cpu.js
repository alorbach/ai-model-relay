'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { combineModelLocks } = require('./build-context');
const { createCpuVerifier } = require('../provision-whisper-small/verify-cpu');
const { createSafeAssetPaths } = require('../provision-whisper-small/asset-paths');

const safe = createSafeAssetPaths(path.resolve(__dirname, '../../..'));
const hash = source => createHash('sha256').update(source).digest('hex');

function selectCpuImages(receipt, pairedSource, variantSource) {
  const contextSource = variantSource ? combineModelLocks(pairedSource, variantSource) : pairedSource;
  const contextSha = hash(contextSource);
  if (receipt.context_sha256?.['model.lock.json'] !== contextSha ||
      (variantSource && receipt.variant_lock_sha256 !== hash(variantSource))) throw Error('Qwen receipt does not match current model lock bytes');
  const lock = JSON.parse(contextSource);
  if (variantSource) {
    if (receipt.provider !== 'qwen-asr' || receipt.shared_layers_verified !== true ||
        receipt.repository !== lock.asr.repo || receipt.revision !== lock.asr.revision) throw Error('Unexpected Qwen 1.7B image receipt');
  } else if (receipt.images?.map(image => image.provider).join(',') !== 'qwen-asr,qwen-aligner' || receipt.runtime_layers_shared !== true) {
    throw Error('Unexpected Qwen 0.6B image receipt');
  }
  return (variantSource ? [receipt] : receipt.images).map(image => {
    const identity = lock[image.provider === 'qwen-asr' ? 'asr' : 'aligner'];
    return { provider: image.provider, image: image.image_id,
      expectedModel: { repository: identity.repo, revision: identity.revision, sha256: contextSha } };
  });
}

async function main() {
  const file = name => path.join(__dirname, name);
  const args = process.argv.slice(2);
  const large = args.length === 1 && args[0] === 'model-17b';
  if (args.length && !large) throw Error('Expected no argument or model-17b');
  const buildReceipt = fs.readFileSync(safe.assertPath(file(large ? 'image-17b.receipt.json' : 'image.receipt.json')));
  const receipt = JSON.parse(buildReceipt);
  const paired = fs.readFileSync(safe.assertPath(file('model.lock.json')));
  const variant = large ? fs.readFileSync(safe.assertPath(file('model-17b.lock.json'))) : undefined;
  const images = selectCpuImages(receipt, paired, variant);
  const script = fs.readFileSync(safe.assertPath(file('verify-cpu.py')));
  const hashes = { build_receipt_sha256: hash(buildReceipt), verification_script_sha256: hash(script),
    verification_wrapper_sha256: hash(fs.readFileSync(safe.assertPath(__filename))),
    shared_harness_sha256: hash(fs.readFileSync(safe.assertPath(require.resolve('../provision-whisper-small/verify-cpu')))) };
  const docker = process.env.ASR_PROVISION_DOCKER || (process.platform === 'win32'
    ? 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe' : '/usr/bin/docker');
  const results = [];
  for (const { image, provider, expectedModel } of images) {
    const memoryGiB = large ? 8 : provider === 'qwen-asr' ? 6 : 4;
    const verify = createCpuVerifier({ docker, image, script, memoryGiB, timeoutMs: 180000, cliTimeoutMs: 20000 });
    const result = await verify();
    if (!result.success || !result.termination_confirmed || result.provider !== provider || !result.ffmpeg_decode_verified ||
        !result.worker_sha256_verified || result.models_loaded !== (provider === 'qwen-asr' ? 2 : 1) ||
        result.repository !== expectedModel.repository || result.revision !== expectedModel.revision ||
        result.model_lock_sha256 !== expectedModel.sha256 || result.model_owner_uid !== 0 || result.model_directory_owner_uid !== 0 ||
        result.runtime_uid !== 10001 || result.model_directory_mode !== '0555' || !result.model_file_modes?.length ||
        result.model_file_modes.some(mode => mode !== '0444' && mode !== '0555')) {
      throw Error(`CPU verification failed for ${provider}: ${result.code || 'invalid_verification_output'}`);
    }
    results.push({ image_id: image, memory_limit_gib: memoryGiB, ...result });
    console.log(`CPU model load verified for ${provider}`);
  }
  const result = { ...hashes, images: results, gpu_tested: false, runtime_evidence_granted: false };
  await safe.writeFile(file(large ? 'cpu-verification-17b.receipt.json' : 'cpu-verification.receipt.json'), JSON.stringify(result, null, 2) + '\n');
}

module.exports = { selectCpuImages };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });

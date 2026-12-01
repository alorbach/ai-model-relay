'use strict';
const assert = require('assert');
const { createLegacyAsrSandbox } = require('../src/asr-legacy-sandbox');
const { validateLegacyAsrSettings } = require('../src/asr-sandbox');
const image = `sha256:${'a'.repeat(64)}`;
const models = [
  { id: 'whisper-small', provider: 'faster-whisper' },
  { id: 'qwen3-asr-0.6b', provider: 'qwen-asr' },
  { id: 'aligner', provider: 'qwen-aligner' },
];
const env = { AI_MODEL_RELAY_ASR_LEGACY_SANDBOX_ENABLED: '1',
  AI_MODEL_RELAY_ASR_DOCKER: process.execPath,
  AI_MODEL_RELAY_ASR_LEGACY_IMAGES: JSON.stringify(Object.fromEntries(models.map(model => [model.id, {
    image_id: image, validated_image: image, provider: model.provider, cuda_verified: true,
    word_timestamps_verified: true, cancellation_verified: true,
  }]))),
};
const payload = { audio_base64: Buffer.from('media').toString('base64'), audio_format: 'mp3', language: 'de-DE' };
const config = { models };
(async () => {
  const seen = [], created = [];
  const legacyImages = env.AI_MODEL_RELAY_ASR_LEGACY_IMAGES;
  let result = { success: true, termination_confirmed: true, text: 'Hallo', duration: 2,
    language: 'de', words: [{ word: 'Hallo', start: 0, end: 1 }] };
  const sandbox = createLegacyAsrSandbox({ env, platform: 'linux', createWorker(options) {
    created.push(options);
    return { async run(settings, session, input) {
      const chunks = [];
      for await (const chunk of input) chunks.push(chunk);
      seen.push({ settings, session, bytes: Buffer.concat(chunks) });
      return result;
    } };
  } });
  assert.strictEqual(createLegacyAsrSandbox({ env: {} }).enabled(), false);
  for (const model of models) {
    const actual = await sandbox.transcribe({ ...payload, model: `local-asr:${model.id}`, lyrics: 'Hallo' }, config, { requestId: 'a' });
    assert.strictEqual(actual.success, true);
    assert.strictEqual(actual.response.model, `local-asr:${model.id}`);
    assert.strictEqual(actual.response.provider_details.asr_provider, model.provider);
    assert.strictEqual(actual.response.duration_seconds, 2);
    assert.strictEqual(seen.at(-1).settings.reference_text, model.provider === 'qwen-aligner' ? 'Hallo' : '');
    assert.strictEqual(seen.at(-1).bytes.toString(), 'media');
    assert.strictEqual(created.at(-1).legacyContract, true);
  }
  assert.strictEqual((await sandbox.transcribe({ ...payload, model: 'local-asr:unknown' }, config)).code, 'asr_model_unavailable');
  assert.strictEqual((await sandbox.transcribe({ ...payload, model: 'local-asr:aligner' }, config)).code, 'qwen_aligner_reference_text_missing');
  const aligner = { ...payload, model: 'local-asr:aligner', reference_text: 'Hallo' };
  const callsBeforeMissingLanguage = seen.length;
  for (const language of [undefined, '   ']) {
    const invalid = await sandbox.transcribe({ ...aligner, language }, config);
    assert.strictEqual(invalid.code, 'qwen_aligner_language_missing');
    assert.strictEqual(invalid.category, 'validation');
    assert.match(invalid.message, /language or locale/);
  }
  assert.strictEqual(seen.length, callsBeforeMissingLanguage);
  assert.strictEqual((await sandbox.transcribe({ ...aligner, language: undefined, locale: 'de-DE' }, config)).success, true);
  assert.strictEqual(seen.at(-1).settings.language, 'de-DE');
  assert.strictEqual((await sandbox.transcribe({ ...payload, model: 'local-asr:qwen3-asr-0.6b', language: undefined }, config)).success, true);
  assert.strictEqual(seen.at(-1).settings.language, null);
  for (const audio_base64 of ['', '!!!!', 'YWJj=', 'a'.repeat(4 * 1024 * 1024) + '!']) {
    assert.strictEqual((await sandbox.transcribe({ ...payload, audio_base64 }, config)).code, 'asr_audio_invalid');
  }
  const missing = createLegacyAsrSandbox({ env: { ...env, AI_MODEL_RELAY_ASR_LEGACY_IMAGES: '{}' }, createWorker() { throw new Error('must not run'); } });
  assert.strictEqual((await missing.transcribe(payload, config)).code, 'asr_sandbox_model_not_validated');
  const unverified = JSON.parse(env.AI_MODEL_RELAY_ASR_LEGACY_IMAGES);
  unverified['whisper-small'].validated_image = `sha256:${'b'.repeat(64)}`;
  const wrong = createLegacyAsrSandbox({ env: { ...env, AI_MODEL_RELAY_ASR_LEGACY_IMAGES: JSON.stringify(unverified) } });
  assert.strictEqual((await wrong.transcribe(payload, config)).code, 'asr_sandbox_model_not_validated');

  env.AI_MODEL_RELAY_ASR_LEGACY_SANDBOX_ENABLED = '0';
  const mixed = { models: [...models, { id: 'whisper-medium', provider: 'faster-whisper' }] };
  const small = { ...payload, model: 'local-asr:whisper-small', audio_base64: '  _w\n', duration_seconds: 3 };
  assert.deepStrictEqual(sandbox.describeMigrated(mixed), {});
  env.AI_MODEL_RELAY_ASR_WHISPER_SMALL_SANDBOX = '1';
  assert.deepStrictEqual(Object.keys(sandbox.describeMigrated(mixed)), ['local-asr:whisper-small']);
  const scopedSmall = await sandbox.transcribe(small, mixed);
  assert.strictEqual(scopedSmall.success, true);
  assert.strictEqual(scopedSmall.response.duration_seconds, 3);
  assert.strictEqual(seen.at(-1).bytes.toString('hex'), 'ff');
  assert.strictEqual(created.at(-1).imageId, 'sha256:5ca28a1d4cb04ce14406cd048d35d97e9ae97d465f2915a431be640bc8dc23c9');
  assert.strictEqual(created.at(-1).verifyRemoval, true);
  const unsupported = createLegacyAsrSandbox({ env, platform: 'darwin', createWorker() { assert.fail('must not create a worker'); } });
  assert.strictEqual(unsupported.describeMigrated(mixed)[small.model].configured, false);
  assert.strictEqual(unsupported.describe(mixed).model_details[small.model].configured, false);
  assert.strictEqual((await unsupported.transcribe(small, mixed)).code, 'asr_operator_configuration_required');

  env.AI_MODEL_RELAY_ASR_WHISPER_MEDIUM_SANDBOX = '1';
  env.AI_MODEL_RELAY_ASR_LEGACY_IMAGES = '{';
  const medium = { ...payload, model: 'local-asr:whisper-medium' };
  assert.strictEqual((await sandbox.transcribe(medium, mixed)).success, true);
  assert.strictEqual(created.at(-1).imageId, 'sha256:9cbc910284974671c13fd9d736ddbac8091bcec287ca37178d56a118f6fafb1e');
  assert.strictEqual(created.at(-1).verifyRemoval, true);
  env.AI_MODEL_RELAY_ASR_DOCKER = 'docker';
  const scopedRunCount = seen.length;
  assert.strictEqual(sandbox.describeMigrated(mixed)[small.model].configured, false);
  assert.strictEqual((await sandbox.transcribe(small, mixed)).code, 'asr_operator_configuration_required');
  assert.strictEqual(seen.length, scopedRunCount);

  env.AI_MODEL_RELAY_ASR_LEGACY_SANDBOX_ENABLED = '1';
  env.AI_MODEL_RELAY_ASR_DOCKER = process.execPath;
  env.AI_MODEL_RELAY_ASR_LEGACY_IMAGES = legacyImages;
  result = { success: false, code: 'asr_timeout', termination_confirmed: true };
  assert.strictEqual((await sandbox.transcribe(payload, config)).code, 'asr_timeout');
  result = { success: true, termination_confirmed: true, text: '', words: [], duration: 1, language: 'de' };
  const empty = await sandbox.transcribe(payload, config);
  assert.strictEqual(empty.success, false);
  assert.strictEqual(empty.code, 'asr_transcription_missing_timestamps');
  assert.strictEqual(empty.category, 'output_detection');
  assert.strictEqual(empty.termination_confirmed, true);
  assert.strictEqual(empty.response, undefined);
  result = { success: true, text: 'must not publish', termination_confirmed: false };
  assert.strictEqual((await sandbox.transcribe(payload, config)).termination_confirmed, false);
  const count = seen.length;
  assert.strictEqual((await sandbox.transcribe({ ...payload, model: 'local-asr:qwen3-asr-0.6b' }, config)).termination_confirmed, false);
  assert.strictEqual(seen.length, count);
  for (const invalid of [{ language: '../path' }, { reference_text: 'x'.repeat(65537) }, { model: 'evil' }, { allow_download: true }]) {
    assert.strictEqual(validateLegacyAsrSettings(invalid), null);
  }
  console.log('legacy ASR sandbox tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });

'use strict';

const { Readable } = require('stream');
const path = require('path');
const { createAsrSandbox, supportsAsrSandboxPlatform, MAX_INPUT_BYTES } = require('./asr-sandbox');
const { WHISPER_EVIDENCE_IMAGES } = require('./asr-whisper-evidence');
const { QWEN_INFERENCE_IMAGES } = require('./asr-qwen-evidence');

const MIGRATION_PROFILES = Object.freeze({
  'whisper-small': { flag: 'AI_MODEL_RELAY_ASR_WHISPER_SMALL_SANDBOX', provider: 'faster-whisper' },
  'whisper-medium': { flag: 'AI_MODEL_RELAY_ASR_WHISPER_MEDIUM_SANDBOX', provider: 'faster-whisper' },
  'qwen3-asr-0.6b': { flag: 'AI_MODEL_RELAY_ASR_QWEN_06B_SANDBOX', provider: 'qwen-asr' },
  'qwen3-forced-aligner-0.6b': { flag: 'AI_MODEL_RELAY_ASR_QWEN_ALIGNER_06B_SANDBOX', provider: 'qwen-aligner' },
});

function verifiedMigrationImage(model) {
  if (MIGRATION_PROFILES[model.id].provider !== model.provider) return null;
  if (model.provider === 'faster-whisper') return WHISPER_EVIDENCE_IMAGES[model.id];
  const image = QWEN_INFERENCE_IMAGES[model.id];
  return image?.cuda_word_timestamps === true && image.inference_cancellation_verified === true &&
    /^sha256:[a-f0-9]{64}$/.test(image.image_id) ? image : null;
}

const computeType = provider => provider === 'faster-whisper' ? 'float16' : 'bfloat16';

// Kept separately from the upload coordinator: enabling that route must never
// silently replace the established transcription API or its selected models.
function createLegacyAsrSandbox({ env = process.env, platform = process.platform, createWorker = createAsrSandbox } = {}) {
  const workers = new Map();
  let quarantined = false;
  function enabled() { return env.AI_MODEL_RELAY_ASR_LEGACY_SANDBOX_ENABLED === '1'; }
  function migrated(slug) { return Object.hasOwn(MIGRATION_PROFILES, slug) && env[MIGRATION_PROFILES[slug].flag] === '1'; }
  const dockerExecutable = () => env.AI_MODEL_RELAY_ASR_DOCKER || '';
  const timeoutMs = () => Number(env.AI_MODEL_RELAY_ASR_TIMEOUT_MS || 900000);
  function workerConfigured() {
    const timeout = timeoutMs();
    return supportsAsrSandboxPlatform(platform) && path.isAbsolute(dockerExecutable()) && Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 1800000;
  }
  function modelDetails(model, asserted, verificationSource) {
    return { model_id: `local-asr:${model.id}`, label: model.label, provider: model.provider,
      device: 'cuda', ready: null, sandbox: true, configured: workerConfigured() && asserted && !quarantined,
      verification_source: verificationSource, runtime_checked: false, allow_download: false, cpu_offload: false };
  }
  function describeMigrated(config) {
    return Object.fromEntries((config.models || []).filter(model => model && model.enabled !== false && migrated(model.id)).map(model => {
      const asserted = !!verifiedMigrationImage(model);
      const source = asserted || Object.hasOwn(WHISPER_EVIDENCE_IMAGES, model.id) ? 'shared_gpu_queue' : 'inference_cancellation_pending';
      return [`local-asr:${model.id}`, { ...modelDetails(model, asserted, source), compute_type: computeType(model.provider) }];
    }));
  }
  function describe(config) {
    let images;
    try { images = JSON.parse(env.AI_MODEL_RELAY_ASR_LEGACY_IMAGES || '{}'); } catch { images = {}; }
    const details = Object.fromEntries((config.models || []).filter(model => model.enabled !== false).map(model => {
      const entry = images && Object.hasOwn(images, model.id) ? images[model.id] : null;
      const asserted = !!entry && ['faster-whisper', 'qwen-asr', 'qwen-aligner'].includes(model.provider) && entry.provider === model.provider && /^sha256:[a-f0-9]{64}$/.test(entry.image_id || '') && entry.validated_image === entry.image_id && entry.cuda_verified === true && entry.word_timestamps_verified === true && entry.cancellation_verified === true;
      return [`local-asr:${model.id}`, modelDetails(model, asserted, 'operator_assertion')];
    }));
    const models = (config.models || []).filter(model => model.enabled !== false);
    const auto = models.find(model => model.id === config.default_model) || models.find(model => model.provider !== 'qwen-aligner');
    return { model_details: details, auto_model: auto ? `local-asr:${auto.id}` : 'local-asr',
      quarantined, runtime_checked: false, sandbox: true };
  }
  const fail = (code, category = 'configuration') => ({ success: false, category, code,
    message: 'Local ASR sandbox is unavailable for this request.', termination_confirmed: !quarantined });
  async function transcribe(payload, config, session = {}) {
    if (quarantined) return fail('asr_termination_unconfirmed');
    const slug = String(payload.model || '').replace(/^(?:local-asr|codex-local:audio):?/, '');
    const scoped = !enabled() && migrated(slug);
    let images;
    if (!scoped) {
      try { images = JSON.parse(env.AI_MODEL_RELAY_ASR_LEGACY_IMAGES || '{}'); } catch { return fail('asr_sandbox_configuration_invalid'); }
      if (!images || typeof images !== 'object' || Array.isArray(images)) return fail('asr_sandbox_configuration_invalid');
    }
    const models = (config.models || []).filter(model => model.enabled !== false);
    const selected = slug && slug !== 'auto'
      ? models.find(model => model.id === slug)
      : models.find(model => model.id === config.default_model) || models.find(model => model.provider !== 'qwen-aligner');
    if (!selected) return fail('asr_model_unavailable', 'validation');
    const pinned = scoped ? verifiedMigrationImage(selected) : null;
    const entry = !scoped && Object.hasOwn(images, selected.id) ? images[selected.id] : null;
    // Evidence is an operator assertion for this exact image, not a runtime
    // claim. Each model has an independent, explicitly provisioned image.
    if (scoped && !pinned) return fail('asr_sandbox_model_not_validated');
    if (pinned && !workerConfigured()) return fail('asr_operator_configuration_required');
    if (!pinned && (!entry || entry.provider !== selected.provider || !/^sha256:[a-f0-9]{64}$/.test(entry.image_id || '') ||
        entry.validated_image !== entry.image_id || entry.cuda_verified !== true ||
        entry.word_timestamps_verified !== true || entry.cancellation_verified !== true)) return fail('asr_sandbox_model_not_validated');
    if (!['faster-whisper', 'qwen-asr', 'qwen-aligner'].includes(selected.provider)) return fail('asr_sandbox_provider_invalid');
    const reference = String(payload.reference_text || payload.referenceText || payload.transcript || payload.lyrics || '').trim();
    if (selected.provider === 'qwen-aligner' && !reference) return fail('qwen_aligner_reference_text_missing', 'validation');
    const language = payload.language || payload.locale || null;
    if (selected.provider === 'qwen-aligner' && (language === null || (typeof language === 'string' && !language.trim()))) {
      return { ...fail('qwen_aligner_language_missing', 'validation'), message: 'Qwen ForcedAligner requires language or locale.' };
    }
    let base64 = payload.audio_base64;
    if (typeof base64 !== 'string' || base64.length > Math.ceil(MAX_INPUT_BYTES / 3) * 4) return fail('asr_audio_invalid', 'validation');
    if (pinned) {
      // The host API also accepts wrapped and unpadded base64 and its URL-safe alphabet.
      base64 = base64.replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/');
      if (!base64.includes('=') && base64.length % 4 >= 2) base64 = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    }
    if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return fail('asr_audio_invalid', 'validation');
    const bytes = Buffer.from(base64, 'base64');
    if (!bytes.length || bytes.length > MAX_INPUT_BYTES) return fail('asr_audio_invalid', 'validation');
    const imageId = (pinned || entry).image_id;
    const key = `${selected.id}:${imageId}:${!!pinned}`;
    let result;
    try {
      if (!workers.has(key)) workers.set(key, createWorker({ enabled: true, platform,
        dockerExecutable: dockerExecutable(), imageId, timeoutMs: timeoutMs(), legacyContract: true,
        ...(pinned ? { verifyRemoval: true } : {}) }));
      result = await workers.get(key).run({ language,
        reference_text: selected.provider === 'qwen-aligner' ? reference : '' }, session, Readable.from(bytes));
    }
    catch { quarantined = true; return fail('asr_termination_unconfirmed'); }
    if (result?.termination_confirmed !== true) { quarantined = true; return fail('asr_termination_unconfirmed'); }
    if (!result.success) return { ...fail(result.code || 'asr_sandbox_failed', 'asr_runtime'), termination_confirmed: true };
    // The legacy API requires explicit word timing even for no-speech output;
    // the upload coordinator intentionally keeps its separate empty-result ABI.
    if (!Array.isArray(result.words) || !result.words.length) return {
      ...fail('asr_transcription_missing_timestamps', 'output_detection'), termination_confirmed: true,
    };
    return { success: true, termination_confirmed: true, response: {
      text: result.text, words: result.words, model: `local-asr:${selected.id}`,
      duration_seconds: pinned ? Number(payload.duration_seconds || result.duration || 0) || undefined : result.duration,
      local_codex: true,
      provider_details: { asr_provider: selected.provider, language: result.language,
        device: 'cuda', compute_type: computeType(selected.provider),
        sandbox: true, image_id: imageId },
    } };
  }
  return { enabled, transcribe, describe, describeMigrated, quarantined: () => quarantined };
}

module.exports = { createLegacyAsrSandbox };

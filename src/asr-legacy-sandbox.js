'use strict';

const { Readable } = require('stream');
const path = require('path');
const { createAsrSandbox, MAX_INPUT_BYTES } = require('./asr-sandbox');

// Kept separately from the upload coordinator: enabling that route must never
// silently replace the established transcription API or its selected models.
function createLegacyAsrSandbox({ env = process.env, createWorker = createAsrSandbox } = {}) {
  const workers = new Map();
  let quarantined = false;
  function enabled() { return env.AI_MODEL_RELAY_ASR_LEGACY_SANDBOX_ENABLED === '1'; }
  function describe(config) {
    let images;
    try { images = JSON.parse(env.AI_MODEL_RELAY_ASR_LEGACY_IMAGES || '{}'); } catch { images = {}; }
    const timeout = Number(env.AI_MODEL_RELAY_ASR_TIMEOUT_MS || 900000);
    const configured = path.isAbsolute(env.AI_MODEL_RELAY_ASR_DOCKER || '') && Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 1800000;
    const details = Object.fromEntries((config.models || []).filter(model => model.enabled !== false).map(model => {
      const entry = images && Object.hasOwn(images, model.id) ? images[model.id] : null;
      const asserted = !!entry && ['faster-whisper', 'qwen-asr', 'qwen-aligner'].includes(model.provider) && entry.provider === model.provider && /^sha256:[a-f0-9]{64}$/.test(entry.image_id || '') && entry.validated_image === entry.image_id && entry.cuda_verified === true && entry.word_timestamps_verified === true && entry.cancellation_verified === true;
      return [`local-asr:${model.id}`, { model_id: `local-asr:${model.id}`, label: model.label,
        provider: model.provider, device: 'cuda', ready: null, sandbox: true,
        configured: configured && asserted && !quarantined, verification_source: 'operator_assertion',
        runtime_checked: false, allow_download: false, cpu_offload: false }];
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
    let images;
    try { images = JSON.parse(env.AI_MODEL_RELAY_ASR_LEGACY_IMAGES || '{}'); } catch { return fail('asr_sandbox_configuration_invalid'); }
    if (!images || typeof images !== 'object' || Array.isArray(images)) return fail('asr_sandbox_configuration_invalid');
    const slug = String(payload.model || '').replace(/^(?:local-asr|codex-local:audio):?/, '');
    const models = (config.models || []).filter(model => model.enabled !== false);
    const selected = slug && slug !== 'auto'
      ? models.find(model => model.id === slug)
      : models.find(model => model.id === config.default_model) || models.find(model => model.provider !== 'qwen-aligner');
    if (!selected) return fail('asr_model_unavailable', 'validation');
    const entry = Object.hasOwn(images, selected.id) ? images[selected.id] : null;
    // Evidence is an operator assertion for this exact image, not a runtime
    // claim. Each model has an independent, explicitly provisioned image.
    if (!entry || entry.provider !== selected.provider || !/^sha256:[a-f0-9]{64}$/.test(entry.image_id || '') ||
        entry.validated_image !== entry.image_id || entry.cuda_verified !== true ||
        entry.word_timestamps_verified !== true || entry.cancellation_verified !== true) return fail('asr_sandbox_model_not_validated');
    if (!['faster-whisper', 'qwen-asr', 'qwen-aligner'].includes(selected.provider)) return fail('asr_sandbox_provider_invalid');
    const reference = String(payload.reference_text || payload.referenceText || payload.transcript || payload.lyrics || '').trim();
    if (selected.provider === 'qwen-aligner' && !reference) return fail('qwen_aligner_reference_text_missing', 'validation');
    const language = payload.language || payload.locale || null;
    if (selected.provider === 'qwen-aligner' && (language === null || (typeof language === 'string' && !language.trim()))) {
      return { ...fail('qwen_aligner_language_missing', 'validation'), message: 'Qwen ForcedAligner requires language or locale.' };
    }
    const base64 = payload.audio_base64;
    if (typeof base64 !== 'string' || base64.length % 4 !== 0 || base64.length > Math.ceil(MAX_INPUT_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return fail('asr_audio_invalid', 'validation');
    const bytes = Buffer.from(base64, 'base64');
    if (!bytes.length || bytes.length > MAX_INPUT_BYTES) return fail('asr_audio_invalid', 'validation');
    const key = `${selected.id}:${entry.image_id}`;
    if (!workers.has(key)) workers.set(key, createWorker({ enabled: true,
      dockerExecutable: env.AI_MODEL_RELAY_ASR_DOCKER || '', imageId: entry.image_id,
      timeoutMs: Number(env.AI_MODEL_RELAY_ASR_TIMEOUT_MS || 900000), legacyContract: true }));
    let result;
    try { result = await workers.get(key).run({ language,
      reference_text: selected.provider === 'qwen-aligner' ? reference : '' }, session, Readable.from(bytes)); }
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
      duration_seconds: result.duration, local_codex: true,
      provider_details: { asr_provider: selected.provider, language: result.language,
        device: 'cuda', compute_type: selected.provider === 'faster-whisper' ? 'float16' : 'bfloat16',
        sandbox: true, image_id: entry.image_id },
    } };
  }
  return { enabled, transcribe, describe };
}

module.exports = { createLegacyAsrSandbox };

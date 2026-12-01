'use strict';

const { createHash, timingSafeEqual } = require('crypto');
const { checkMediaOperatorGpu } = require('./media-operator-gpu-preflight');
const { createCandidateImageUpscaleSandbox, createCandidateImageUpscaleCancellationSandbox, CANDIDATE_IMAGE_ID, CANDIDATE_WORKER_SHA256, PROFILES } = require('./upscale-image-sandbox');
const { CANCELLATION_MODEL, CANCELLATION_FIXTURE_SIZE, CANCELLATION_WORKER_SHA256, matchesCancellationFixture } = require('./upscale-image-cancellation');
const { APISR_MODEL, hasRestrictedUseAcknowledgement, savedRestrictedUseAcknowledgement } = require('./upscale-image-consent');

const OPERATOR_IMAGE_UPSCALE_PATH = '/v1/relay/operator-test/image-upscale';
const CHECKPOINTS = Object.freeze({
  'model-relay:local-upscale:swinir-classical-x2': '2032ebf8f401dd3ce2fae5f3852117cb72101ec6ed8358faa64c2a3fa09ed4ac',
  'model-relay:local-upscale:realesrgan-x2plus': '49fafd45f8fd7aa8d31ab2a22d14d91b536c34494a5cfe31eb5d89c2fa266abb',
  'model-relay:local-upscale:realesrgan-x4plus': '4fa0d38905f75ac06eb49a7951b426670021be3018265fd191d2125df9d682f1',
  'model-relay:local-upscale:drct-classical-x4': 'fe104903aa8fe897b85605a733c8c7907e40c02f066e53c6cbac2f3f0c838dd9',
  'model-relay:local-upscale:hat-s-classical-x2': '3e249a901c2aed6b82548875e21847ef6c015a40c814237a7a0abb10c69d5ddf',
  'model-relay:local-upscale:hat-s-classical-x4': 'a92f81bd2c0c1aaa371a6e4d6cac69e749fde2e36196885ee47a4a3667542c9a',
  'model-relay:local-upscale:apisr-anime-x2': '3b0d2b3a3c0461ac17d00f4f32240666fb832b738ea5a48449b1acf07fbb07e5',
});

function operatorImageUpscaleConfigFromEnv(env = process.env) {
  return {
    enabled: env.AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E === '1',
    cancellationProbe: env.AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E_CANCELLATION === '1',
    apisrTestAccepted: env.AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E_APISR_TEST_ACCEPTED === '1',
    origin: env.AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E_ORIGIN || '',
    tokenSha256: env.AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E_TOKEN_SHA256 || '',
    dockerExecutable: env.AI_MODEL_RELAY_IMAGE_UPSCALE_DOCKER || '',
  };
}

function createOperatorImageUpscaleContext(config, security, { spawn, gpuPreflight = checkMediaOperatorGpu } = {}) {
  const { origin, tokenSha256, dockerExecutable } = config;
  const enabled = config.enabled === true && typeof origin === 'string' && origin !== '' &&
    security.normalizeOrigin(origin) === origin && typeof tokenSha256 === 'string' && /^[a-f0-9]{64}$/.test(tokenSha256);
  const tokenDigest = enabled ? Buffer.from(tokenSha256, 'hex') : null;
  const matchesToken = token => tokenDigest !== null && typeof token === 'string' && token.length > 0 && token.length <= 4096 &&
    timingSafeEqual(createHash('sha256').update(token).digest(), tokenDigest);
  const currentPairing = () => enabled && matchesToken(security.getPairing(origin)?.token);
  const cancellation = config.cancellationProbe === true ? Object.freeze({ workerSha256: CANCELLATION_WORKER_SHA256,
    inputBytes: CANCELLATION_FIXTURE_SIZE, matchesFixture: matchesCancellationFixture }) : null;
  const allowsModel = model => (!cancellation || model === CANCELLATION_MODEL) &&
    Object.hasOwn(CHECKPOINTS, model) && PROFILES[model]?.checksum === CHECKPOINTS[model];
  const createCandidate = cancellation ? createCandidateImageUpscaleCancellationSandbox : createCandidateImageUpscaleSandbox;
  const candidate = createCandidate({ enabled, dockerExecutable, timeoutMs: 120000, spawn,
    operatorFailureDiagnostics: !cancellation,
    operatorRestrictedTestAccepted: !cancellation && config.apisrTestAccepted === true });
  const denied = code => ({ success: false, code, category: 'configuration', termination_confirmed: true });

  return { enabled, origin, matchesToken, currentPairing, allowsModel, cancellation, sandbox: {
    availability: candidate.availability,
    async run(payload, session, observer) {
      if (!currentPairing()) return denied('local_upscale_operator_pairing_required');
      if (!allowsModel(payload.model)) return denied('local_upscale_sandbox_model_unavailable');
      if (payload.model === APISR_MODEL && config.apisrTestAccepted !== true) {
        let accepted = false;
        try { accepted = hasRestrictedUseAcknowledgement(APISR_MODEL, savedRestrictedUseAcknowledgement(APISR_MODEL)); } catch {}
        if (!accepted) return denied('local_upscale_restriction_acknowledgement_required');
      }
      const inspected = await candidate.inspectCandidate(session);
      if (!inspected.success) return inspected;
      const gpu = await gpuPreflight({ signal: session.signal, dockerExecutable, minimumFreeMiB: 6144 });
      if (gpu) return gpu;
      if (!currentPairing()) return denied('local_upscale_operator_pairing_required');
      const result = await candidate.run(payload, session, observer);
      return result.success ? { ...result, operator_test: true, image_id: CANDIDATE_IMAGE_ID,
        worker_sha256: cancellation?.workerSha256 || CANDIDATE_WORKER_SHA256 } : result;
    },
  } };
}

module.exports = { OPERATOR_IMAGE_UPSCALE_PATH, operatorImageUpscaleConfigFromEnv, createOperatorImageUpscaleContext };

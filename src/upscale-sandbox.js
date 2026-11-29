'use strict';

// Deliberately unconnected. Configuration cannot substitute for sandbox and
// GPU acceptance evidence. There is no host-Python fallback or launch path.
const LIMITS = Object.freeze({ input_bytes: 32 * 1024 ** 2, output_bytes: 128 * 1024 ** 2,
  frames: 1800, duration_seconds: 60, source_width: 512, source_height: 512,
  output_pixels: 2048 * 2048, tile: 128 });
const MODELS = Object.freeze({
  2: 'model-relay:local-upscale:realesrgan-x2plus',
  4: 'model-relay:local-upscale:realesrgan-x4plus',
});

function validateUpscaleSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['scale', 'model'].includes(key)) ||
      !Number.isInteger(value.scale) || ![2, 4].includes(value.scale) ||
      (value.model !== undefined && value.model !== MODELS[value.scale])) return null;
  return { scale: value.scale, model: MODELS[value.scale] };
}

function createUpscaleSandbox() {
  return {
    availability() {
      return { operational: false, enabled: false, connected: false, verified: false,
        state: 'upscale_sandbox_acceptance_required', cuda_only: true,
        gpu_memory_isolated: false, scales: [2, 4], models: { ...MODELS }, limits: { ...LIMITS } };
    },
    async run(payload, session = {}, input) {
      // Release a handed-in stream without consuming or staging attacker bytes.
      if (input && typeof input.destroy === 'function') input.destroy();
      return { success: false, code: validateUpscaleSettings(payload)
        ? 'upscale_sandbox_disabled' : 'upscale_payload_invalid', termination_confirmed: true };
    },
  };
}

module.exports = { createUpscaleSandbox, validateUpscaleSettings, LIMITS, MODELS };

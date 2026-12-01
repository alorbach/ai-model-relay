'use strict';

// Model IDs remain identical to the native image contract. This registry is
// deliberately separate from mutable operator/host installation settings.
const definitions = [
  ['swinir-classical-x2', 'swinir', 2, 'classical', '001_classicalSR_DF2K_s64w8_SwinIR-M_x2.pth', '2032ebf8f401dd3ce2fae5f3852117cb72101ec6ed8358faa64c2a3fa09ed4ac'],
  ['realesrgan-x2plus', 'realesrgan', 2, 'real_world', 'RealESRGAN_x2plus.pth', '49fafd45f8fd7aa8d31ab2a22d14d91b536c34494a5cfe31eb5d89c2fa266abb'],
  ['realesrgan-x4plus', 'realesrgan', 4, 'real_world', 'RealESRGAN_x4plus.pth', '4fa0d38905f75ac06eb49a7951b426670021be3018265fd191d2125df9d682f1'],
  ['drct-classical-x2', 'drct', 2, 'classical', '', ''],
  ['drct-classical-x4', 'drct', 4, 'classical', 'DRCT_SRx4.pth', 'fe104903aa8fe897b85605a733c8c7907e40c02f066e53c6cbac2f3f0c838dd9'],
  ['hat-s-classical-x2', 'hat-s', 2, 'classical', 'HAT_SRx2.pth', '3e249a901c2aed6b82548875e21847ef6c015a40c814237a7a0abb10c69d5ddf'],
  ['hat-s-classical-x4', 'hat-s', 4, 'classical', 'HAT_SRx4.pth', 'a92f81bd2c0c1aaa371a6e4d6cac69e749fde2e36196885ee47a4a3667542c9a'],
  ['apisr-anime-x2', 'apisr', 2, 'anime', '2x_APISR_RRDB_GAN_generator.pth', '3b0d2b3a3c0461ac17d00f4f32240666fb832b738ea5a48449b1acf07fbb07e5'],
];
const PROFILES = Object.freeze(Object.fromEntries(definitions.map(([name, engine, scale, model_class, weight, checksum]) => {
  const id = `model-relay:local-upscale:${name}`;
  return [id, Object.freeze({ id, engine, scale, model_class, weight, checksum,
    // The currently reviewed immutable image only includes Real-ESRGAN.
    image_verified: engine === 'realesrgan',
    blocked_reason: !checksum ? 'operator_weight_required' : engine !== 'realesrgan' ? 'sandbox_image_unprovisioned' : '',
    academic_only: engine === 'apisr' })];
})));
// Only these profiles have been exercised with the candidate CUDA image.
const MIGRATABLE_MODELS = Object.freeze({
  REALESRGAN_X2PLUS: 'model-relay:local-upscale:realesrgan-x2plus',
  REALESRGAN_X4PLUS: 'model-relay:local-upscale:realesrgan-x4plus',
  DRCT_CLASSICAL_X4: 'model-relay:local-upscale:drct-classical-x4',
  HAT_S_CLASSICAL_X4: 'model-relay:local-upscale:hat-s-classical-x4',
  APISR_ANIME_X2: 'model-relay:local-upscale:apisr-anime-x2',
});
module.exports = { PROFILES, MIGRATABLE_MODELS };

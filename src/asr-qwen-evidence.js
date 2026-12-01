'use strict';

// CPU-verified operator images from qwen-inference-evidence/cpu-overlay.receipt.json. Serving also requires the
// reviewed CUDA word-timing and inference-cancellation receipt for that image.
const QWEN_INFERENCE_IMAGES = Object.freeze({
  'qwen3-asr-0.6b': Object.freeze({
    image_id: 'sha256:8354f11a90e197a88864ae3b099d9cdbb0fadae00fd7749a464c74dc22e9163e',
    parent_image_id: 'sha256:3e8c68a83cd2c509ae8324f6d35599610bbf3d01feef2b7d7a7d5c63e1990de1',
    // Build53 shared-queue receipt SHA-256: 337234757675b2000ec5b6afd7912d313d142fd424d703d78d4d1b12f21c0974.
    cuda_word_timestamps: true,
    inference_cancellation_verified: true,
  }),
  'qwen3-forced-aligner-0.6b': Object.freeze({
    image_id: 'sha256:8fe0ef7a1b315d4b7d73911f02fbd69c0183e4c6eee00008a5709cb11c472324',
    parent_image_id: 'sha256:06b0e279c4c0a3c6a459d4dfc564feadad0a70ebd2f49cd811c58713bfeedd43',
  }),
});

module.exports = { QWEN_INFERENCE_IMAGES };

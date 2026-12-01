'use strict';

const { createHash } = require('crypto');
const { isDeepStrictEqual } = require('util');
const candidateWorker = require('./upscale-image-worker');

const CANCELLATION_MODEL = 'model-relay:local-upscale:realesrgan-x4plus';
const CANCELLATION_FIXTURE_SIZE = 17782;
const CANCELLATION_FIXTURE_SHA256 = '1323ecb8d9f67e1f7839161f08a020e93c64a774585acce5c2ee0d4a9b882489';
const CANCELLATION_PAUSED_PHASE = 'paused_after_first_cuda_forward';
const CANCELLATION_SETTINGS = Object.freeze({
  model: CANCELLATION_MODEL, scale: 4, source_mime_type: 'image/png', output_policy: 'retain_native_x4',
  crop_pixels: Object.freeze({ left: 0, top: 0, right: 1024, bottom: 1024, width: 1024, height: 1024 }),
  output_print: Object.freeze({ width: 4096, height: 4096 }),
  target_print: Object.freeze({ width: 4096, height: 4096 }),
});

function matchesCancellationFixture(settings, bytes) {
  return bytes.length === CANCELLATION_FIXTURE_SIZE &&
    isDeepStrictEqual(settings, { ...CANCELLATION_SETTINGS, source_bytes: CANCELLATION_FIXTURE_SIZE }) &&
    createHash('sha256').update(bytes).digest('hex') === CANCELLATION_FIXTURE_SHA256;
}

const firstForward = 'relay-image-cancellation-v1:cuda-first-forward-barrier';
const inferenceEnded = 'relay-image-cancellation-v1:inference-ended';
const uninstrumented = '            result, _ = runner.enhance(np.asarray(selected)[:, :, ::-1].copy(), outscale=scale)';
// The same immutable image runs the repository-controlled Python via -c.
// Keep this test worker distinct from the original candidate and serving pins.
const CANCELLATION_WORKER = candidateWorker.replace(uninstrumented, String.raw`            from threading import Event

            def after_forward(_module, _args, output):
                require(output.is_cuda)
                torch.cuda.synchronize(output.device)
                sys.stderr.write('${firstForward}\n')
                sys.stderr.flush()
                # The host bounds the job lifetime and cancels this worker.
                # Keep the first forward inside its hook until termination.
                Event().wait()
                raise RuntimeError('operator_cancellation_barrier_released')

            hook = runner.model.register_forward_hook(after_forward)
            try:
    ${uninstrumented}
            finally:
                sys.stderr.write('${inferenceEnded}\n')
                sys.stderr.flush()
                hook.remove()`);
const CANCELLATION_WORKER_SHA256 = '437b02a10ee33b8dfab910bfc3ca46d4dce88eaf2cf2e3fe75641c89db955ff3';

function observeCancellationInference(onPhase) {
  let remainder = '', overlong = false, phase = 'waiting';
  return chunk => {
    const lines = chunk.toString('latin1').split('\n');
    for (const [index, part] of lines.entries()) {
      overlong ||= remainder.length + part.length > 128;
      if (!overlong) remainder += part;
      if (index === lines.length - 1) break;
      const line = overlong ? '' : remainder.replace(/\r$/, '');
      remainder = ''; overlong = false;
      if (line === firstForward && phase === 'waiting') onPhase(phase = CANCELLATION_PAUSED_PHASE);
      if (line === inferenceEnded && phase !== 'inference_ended') onPhase(phase = 'inference_ended');
    }
  };
}

module.exports = { CANCELLATION_MODEL, CANCELLATION_FIXTURE_SIZE, CANCELLATION_FIXTURE_SHA256, CANCELLATION_PAUSED_PHASE, CANCELLATION_SETTINGS,
  CANCELLATION_WORKER, CANCELLATION_WORKER_SHA256, matchesCancellationFixture, observeCancellationInference };

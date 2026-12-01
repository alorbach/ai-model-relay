'use strict';

const { createHash, timingSafeEqual } = require('crypto');
const { addAbortSignal } = require('stream');

const OPERATOR_VIDEO_PREFIX = '/v1/relay/operator/video-upscale';
const OPERATOR_VIDEO_HEADER = 'x-relay-video-acceptance-token';
const OPERATOR_VIDEO_TOKEN_HASH_ENV = 'AI_MODEL_RELAY_UPSCALE_VIDEO_ACCEPTANCE_TOKEN_SHA256';
const OPERATOR_VIDEO_FAULTS_ENV = 'AI_MODEL_RELAY_UPSCALE_VIDEO_FAULT_ACCEPTANCE';
const OPERATOR_VIDEO_BARRIER_ENV = 'AI_MODEL_RELAY_UPSCALE_VIDEO_LIFECYCLE_ACCEPTANCE';
const SHA256 = /^[a-f0-9]{64}$/;
const VIDEO_ACCEPTANCE_FIXTURES = Object.freeze([
  Object.freeze({ name: 'no-audio', sizeBytes: 2208, sha256: '3290af4861efc105eb78f8807866cee480d54a7a3d643ae58f38c7b5ccfc22b0' }),
  Object.freeze({ name: 'with-pcm', sizeBytes: 17758, sha256: 'bb57cc9725fb366a01ea7e06c7b1c32f1c93b6a7946637d84954692b8bbd41dd' }),
]);
const VIDEO_FAULT_CASES = Object.freeze({
  truncated: Object.freeze({ fixture: Object.freeze({ name: 'truncated', sizeBytes: 16, sha256: '0b09a07519fddd42d191f0381db30f6e816e69ce108100a8571910d8c776cad0' }), scale: 2, expected: 'rejected' }),
  'extra-video': Object.freeze({ fixture: Object.freeze({ name: 'extra-video', sizeBytes: 3069, sha256: 'abbad08ad2a627feb62b84d4174810a4f006c0b757a58cfd1500ec5f5a6fb851' }), scale: 2, expected: 'rejected' }),
  'oversize-dimensions': Object.freeze({ fixture: Object.freeze({ name: 'oversize-dimensions', sizeBytes: 4591, sha256: 'a61f1668a6ad223603d602bfbc671dba5f9e58af73d2a8c33075924a85a5b5e7' }), scale: 2, expected: 'rejected' }),
});
const VIDEO_BARRIER_CASES = Object.freeze({
  'cancel-running': Object.freeze({ fixture: VIDEO_ACCEPTANCE_FIXTURES[0], scale: 2, expected: 'cancelled_after_cuda_forward' }),
  'timeout-running': Object.freeze({ fixture: VIDEO_ACCEPTANCE_FIXTURES[0], scale: 2, expected: 'timed_out_after_cuda_forward' }),
});
const VIDEO_BARRIER_PAUSED = 'paused_after_first_cuda_forward';
const VIDEO_BARRIER_TIMEOUT_MS = 5000;
const VIDEO_BARRIER_MARKER = 'relay-video-barrier-v1:';
const VIDEO_OOM_CASE = 'allocator-oom';
const VIDEO_OOM_SPEC = Object.freeze({ fixture: VIDEO_ACCEPTANCE_FIXTURES[0], scale: 2, expected: 'cuda_allocator_oom' });
const VIDEO_OOM_MARKER = 'relay-video-allocator-oom-v1:';
const VIDEO_OOM_EXIT_CODE = 76;
const VIDEO_OOM_LIMIT_BYTES = 16 * 1024 ** 2;
const VIDEO_OOM_ALLOCATION_BYTES = 64 * 1024 ** 2;

// Wrap the producer from the pinned image without changing its pipeline or
// model. Scale 2 is the only supported acceptance fixture profile.
const videoProbeWorker = hook => String.raw`
import sys
from threading import Event

sys.path.insert(0, '/opt/relay')
import experiment

nonce = sys.argv.pop()
if sys.argv[1:] != ['2'] or len(nonce) != 32 or any(ch not in '0123456789abcdef' for ch in nonce):
    raise SystemExit(1)

original_runner_for = experiment.runner_for

def runner_for(scale):
    import torch
    runner = original_runner_for(scale)

    def after_forward(_module, _args, output):
        if not isinstance(output, torch.Tensor) or not output.is_cuda:
            raise SystemExit(1)
        torch.cuda.synchronize(output.device)
${hook}

    runner.model.register_forward_hook(after_forward)
    return runner

experiment.runner_for = runner_for
experiment.main()
`;
const VIDEO_BARRIER_WORKER = videoProbeWorker(String.raw`        sys.stderr.write('${VIDEO_BARRIER_MARKER}' + nonce + '\n')
        sys.stderr.flush()
        Event().wait()
        raise SystemExit(1)`);
const VIDEO_BARRIER_WORKER_SHA256 = createHash('sha256').update(VIDEO_BARRIER_WORKER).digest('hex');
const VIDEO_OOM_WORKER = videoProbeWorker(String.raw`        device = output.device
        total_bytes = torch.cuda.get_device_properties(device).total_memory
        if total_bytes <= ${VIDEO_OOM_ALLOCATION_BYTES} or torch.cuda.get_allocator_backend() != 'native':
            raise SystemExit(1)
        torch.cuda.empty_cache()
        torch.cuda.set_per_process_memory_fraction(${VIDEO_OOM_LIMIT_BYTES} / total_bytes, device)
        try:
            torch.empty((${VIDEO_OOM_ALLOCATION_BYTES},), dtype=torch.uint8, device=device)
        except torch.cuda.OutOfMemoryError:
            sys.stderr.write('${VIDEO_OOM_MARKER}' + nonce + '\n')
            sys.stderr.flush()
            raise SystemExit(${VIDEO_OOM_EXIT_CODE})
        raise SystemExit(1)`);
const VIDEO_OOM_WORKER_SHA256 = createHash('sha256').update(VIDEO_OOM_WORKER).digest('hex');

function observeVideoMarker(prefix, nonce, onMarker) {
  const marker = prefix + nonce;
  let line = '', overlong = false, observed = false;
  return chunk => {
    for (const [index, part] of chunk.toString('latin1').split('\n').entries()) {
      if (index > 0) {
        if (!overlong && line.replace(/\r$/, '') === marker && !observed) {
          observed = true;
          onMarker();
        }
        line = '';
        overlong = false;
      }
      overlong ||= line.length + part.length > marker.length + 1;
      if (!overlong) line += part;
    }
  };
}

function operatorVideoTokenMatches(req, tokenHash) {
  const token = req.headers[OPERATOR_VIDEO_HEADER];
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress) &&
    typeof tokenHash === 'string' && SHA256.test(tokenHash) &&
    typeof token === 'string' && SHA256.test(token) &&
    timingSafeEqual(createHash('sha256').update(token).digest(), Buffer.from(tokenHash, 'hex'));
}

function identifyVideoAcceptanceFixture({ sizeBytes, sha256 }, fixtures = VIDEO_ACCEPTANCE_FIXTURES) {
  return fixtures.find(fixture => fixture.sizeBytes === sizeBytes && fixture.sha256 === sha256);
}

async function readVideoAcceptanceFixture(pinned, fixture, signal) {
  const hash = createHash('sha256');
  const parts = [];
  let size = 0;
  const source = addAbortSignal(signal, await pinned.open());
  for await (const chunk of source) {
    size += chunk.length;
    if (size > fixture.sizeBytes) throw new Error('upscale_acceptance_fixture_invalid');
    hash.update(chunk);
    parts.push(chunk);
  }
  if (size !== fixture.sizeBytes || hash.digest('hex') !== fixture.sha256) throw new Error('upscale_acceptance_fixture_invalid');
  return Buffer.concat(parts, size);
}

module.exports = {
  OPERATOR_VIDEO_PREFIX, OPERATOR_VIDEO_HEADER, OPERATOR_VIDEO_TOKEN_HASH_ENV, OPERATOR_VIDEO_FAULTS_ENV, OPERATOR_VIDEO_BARRIER_ENV,
  VIDEO_ACCEPTANCE_FIXTURES, VIDEO_FAULT_CASES, VIDEO_BARRIER_CASES,
  VIDEO_BARRIER_PAUSED, VIDEO_BARRIER_TIMEOUT_MS, VIDEO_BARRIER_MARKER,
  VIDEO_BARRIER_WORKER, VIDEO_BARRIER_WORKER_SHA256,
  VIDEO_OOM_CASE, VIDEO_OOM_SPEC, VIDEO_OOM_MARKER, VIDEO_OOM_EXIT_CODE, VIDEO_OOM_LIMIT_BYTES, VIDEO_OOM_ALLOCATION_BYTES,
  VIDEO_OOM_WORKER, VIDEO_OOM_WORKER_SHA256, observeVideoMarker,
  operatorVideoTokenMatches, identifyVideoAcceptanceFixture, readVideoAcceptanceFixture,
};

'use strict';

const TOKEN_ENV = 'RELAY_ASR_OPERATOR_EVIDENCE_TOKEN';
const MAX_FRAME_BYTES = 96;
// CPU overlay receipt and Build49 shared-queue CUDA and cancellation runs.
const WHISPER_EVIDENCE_IMAGES = Object.freeze({
  'whisper-small': Object.freeze({
    image_id: 'sha256:5ca28a1d4cb04ce14406cd048d35d97e9ae97d465f2915a431be640bc8dc23c9',
    parent_image_id: 'sha256:22e67454071d06a2e8b6002a66065f281fbc74157b05d875e4e9d2d30271d58c',
  }),
  'whisper-medium': Object.freeze({
    image_id: 'sha256:9cbc910284974671c13fd9d736ddbac8091bcec287ca37178d56a118f6fafb1e',
    parent_image_id: 'sha256:bfe4e90a5c97495bc86bb639c38e64e89addf57ee53efda6d72f67d97f43e6f5',
  }),
});

function createAsrProgress(token, requestCancellation, qwen = false) {
  const prefix = `relay-asr-${qwen ? 'qwen' : 'whisper'}-v1 ${token} `;
  const progressEvent = qwen ? 'forward' : 'decoded';
  let line = '', overflow = false, observed = false, finished = false, invalid = false;
  let ownerCancelled = false, requested = false;

  function push(chunk) {
    for (const byte of chunk) {
      if (byte !== 10) {
        if (line.length === MAX_FRAME_BYTES) overflow = true;
        if (!overflow) line += String.fromCharCode(byte);
        continue;
      }
      if (line.startsWith(prefix)) {
        const event = line.slice(prefix.length);
        if (!overflow && event === progressEvent && !observed && !finished) observed = true;
        else if (!overflow && event === 'finished' && !finished) finished = true;
        else invalid = true;
      }
      line = '';
      overflow = false;
    }
    if (observed && !finished && !invalid && !requested) {
      requested = true;
      try { ownerCancelled = requestCancellation() === true; } catch { /* The ordinary timeout owns teardown. */ }
    }
  }

  return {
    push,
    canCancel: () => requested && observed && !finished && !invalid,
    verify: () => ownerCancelled && !finished && !invalid &&
      !(line && (line.startsWith(prefix) || prefix.startsWith(line))),
  };
}

module.exports = { createAsrProgress, TOKEN_ENV, WHISPER_EVIDENCE_IMAGES };

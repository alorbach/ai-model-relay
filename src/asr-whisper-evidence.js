'use strict';

const TOKEN_ENV = 'RELAY_ASR_OPERATOR_EVIDENCE_TOKEN';
const MAX_FRAME_BYTES = 96;

function createWhisperProgress(token, requestCancellation) {
  const prefix = `relay-asr-whisper-v1 ${token} `;
  let line = '', overflow = false, decoded = false, finished = false, invalid = false;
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
        if (!overflow && event === 'decoded' && !decoded && !finished) decoded = true;
        else if (!overflow && event === 'finished' && !finished) finished = true;
        else invalid = true;
      }
      line = '';
      overflow = false;
    }
    if (decoded && !finished && !invalid && !requested) {
      requested = true;
      try { ownerCancelled = requestCancellation() === true; } catch { /* The ordinary timeout owns teardown. */ }
    }
  }

  return {
    push,
    canCancel: () => requested && decoded && !finished && !invalid,
    verify: () => ownerCancelled && !finished && !invalid &&
      !(line && (line.startsWith(prefix) || prefix.startsWith(line))),
  };
}

module.exports = { createWhisperProgress, TOKEN_ENV };

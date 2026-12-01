'use strict';

const { createHash, timingSafeEqual } = require('crypto');
const { addAbortSignal } = require('stream');

const OPERATOR_VIDEO_PREFIX = '/v1/relay/operator/video-upscale';
const OPERATOR_VIDEO_HEADER = 'x-relay-video-acceptance-token';
const OPERATOR_VIDEO_TOKEN_HASH_ENV = 'AI_MODEL_RELAY_UPSCALE_VIDEO_ACCEPTANCE_TOKEN_SHA256';
const SHA256 = /^[a-f0-9]{64}$/;
const VIDEO_ACCEPTANCE_FIXTURES = Object.freeze([
  Object.freeze({ name: 'no-audio', sizeBytes: 2208, sha256: '3290af4861efc105eb78f8807866cee480d54a7a3d643ae58f38c7b5ccfc22b0' }),
  Object.freeze({ name: 'with-pcm', sizeBytes: 17758, sha256: 'bb57cc9725fb366a01ea7e06c7b1c32f1c93b6a7946637d84954692b8bbd41dd' }),
]);

function operatorVideoTokenMatches(req, tokenHash) {
  const token = req.headers[OPERATOR_VIDEO_HEADER];
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress) &&
    typeof tokenHash === 'string' && SHA256.test(tokenHash) &&
    typeof token === 'string' && SHA256.test(token) &&
    timingSafeEqual(createHash('sha256').update(token).digest(), Buffer.from(tokenHash, 'hex'));
}

function identifyVideoAcceptanceFixture({ sizeBytes, sha256 }) {
  return VIDEO_ACCEPTANCE_FIXTURES.find(fixture => fixture.sizeBytes === sizeBytes && fixture.sha256 === sha256);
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
  OPERATOR_VIDEO_PREFIX, OPERATOR_VIDEO_HEADER, OPERATOR_VIDEO_TOKEN_HASH_ENV, VIDEO_ACCEPTANCE_FIXTURES,
  operatorVideoTokenMatches, identifyVideoAcceptanceFixture, readVideoAcceptanceFixture,
};

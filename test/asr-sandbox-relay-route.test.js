'use strict';
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
// Imports must never read/write a user's live runtime state during this test.
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-asr-route-test-'));
fs.writeFileSync(path.join(stateDir, 'state.json'), '{}');
process.env.AI_MODEL_RELAY_STATE_DIR = stateDir;
const { createServer } = require('../src/server');
const { createBackendRegistry } = require('../src/backend-registry');
const { createLegacyAsrSandbox } = require('../src/asr-legacy-sandbox');

function request(port, model, id, extra = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ job_token: 'test-token', request_hash: `hash-${id}`, request_id: `asr-${id}`,
      payload: { model, audio_base64: Buffer.from('media fixture').toString('base64'), language: 'de', ...extra } });
    const req = http.request({ hostname: '127.0.0.1', port, path: '/v1/relay/jobs/transcribe', method: 'POST',
      headers: { Origin: 'http://127.0.0.1:8787', 'X-Alorbach-Bridge-Token': 'paired-token',
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => {
      let data = '';
      res.setEncoding('utf8'); res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
    });
    req.on('error', reject); req.end(body);
  });
}

(async () => {
  const config = { default_model: 'whisper-small', models: [
    { id: 'whisper-small', provider: 'faster-whisper' },
    { id: 'qwen3-asr-0.6b', provider: 'qwen-asr' },
  ] };
  const image = `sha256:${'a'.repeat(64)}`;
  const entry = { provider: 'faster-whisper', image_id: image, validated_image: image,
    cuda_verified: true, word_timestamps_verified: true, cancellation_verified: true };
  const env = { AI_MODEL_RELAY_ASR_LEGACY_SANDBOX_ENABLED: '1', AI_MODEL_RELAY_ASR_DOCKER: process.execPath,
    AI_MODEL_RELAY_ASR_LEGACY_IMAGES: JSON.stringify({ 'whisper-small': entry }) };
  Object.assign(process.env, env);
  const asr = require('../src/asr');
  const securityModule = require('../src/security');
  const originalReadState = securityModule.readState;
  securityModule.readState = () => ({ asr: config });
  let runs = 0;
  const adapter = createLegacyAsrSandbox({ env, createWorker: () => ({ async run(settings, session, input) {
    runs++;
    for await (const chunk of input) assert(Buffer.isBuffer(chunk));
    assert(session.signal);
    return { success: true, termination_confirmed: true, text: 'Hallo', language: settings.language,
      duration: 1, words: [{ word: 'Hallo', start: 0, end: 1 }] };
  } }) });
  const codex = {
    checkStatus: () => ({ success: true, message: 'test' }),
    capabilities: () => ({ success: true, bridge_features: {}, codex: {} }),
    models: () => ({ success: true, models: { text: [], image: [], audio: ['local-asr'] } }),
    // Use the real exported ASR status contract; only the GPU worker is fake.
    asrStatus: () => asr.capabilities(),
    transcribe: (payload, session) => adapter.transcribe(payload, config, session),
  };
  const registry = createBackendRegistry({ codex });
  for (const model of ['local-asr:whisper-small', 'model-relay:local-asr:whisper-small', 'model-relay:local-asr:auto', 'codex-local:audio:whisper-small']) {
    const resolved = registry.resolve('transcribe', { model });
    assert(!resolved.error, `${model} should resolve`);
    assert.strictEqual(resolved.capabilities.ready, null);
    assert.strictEqual(resolved.capabilities.runtime_checked, false);
  }
  for (const model of ['model-relay:local-asr:qwen3-asr-0.6b', 'model-relay:local-asr:unknown']) {
    assert.strictEqual(registry.resolve('transcribe', { model }).error.code, 'backend_unavailable');
  }
  // Saved auto selection must not fall through to some other configured image.
  config.default_model = 'qwen3-asr-0.6b';
  assert(registry.resolve('transcribe', { model: 'model-relay:local-asr:auto' }).error);
  config.default_model = 'whisper-small';
  // An unset default selects the first enabled transcription model, skipping
  // disabled entries and align-only models exactly as the legacy adapter does.
  config.default_model = '';
  config.models.unshift({ id: 'disabled-first', provider: 'faster-whisper', enabled: false },
    { id: 'aligner-first', provider: 'qwen-aligner' });
  assert.strictEqual(codex.asrStatus().auto_model, 'local-asr:whisper-small');
  assert(!registry.resolve('transcribe', { model: 'model-relay:local-asr:auto' }).error);
  assert(!registry.resolve('transcribe', { model: 'whisper-small', provider: 'local-asr' }).error);
  assert(!registry.resolve('transcribe', { provider: 'local-asr' }).error);
  assert(registry.resolve('transcribe', { model: 'qwen3-asr-0.6b', provider: 'local-asr' }).error);
  const security = {
    MAX_BODY_BYTES: 12 * 1024 * 1024, createPairingCode: () => '123456', createToken: () => 'paired-token',
    getPairing: () => ({ token: 'paired-token', paired_at: 'now' }),
    getPairings: () => ({ 'http://127.0.0.1:8787': { token: 'paired-token', paired_at: 'now' } }),
    isLocalAddress: () => true, normalizeOrigin: origin => { try { return new URL(origin).origin; } catch { return ''; } },
    removePairing() {}, savePairing() {}, validateBridgeToken: (origin, token) => !!origin && token === 'paired-token',
  };
  const server = createServer({ codex, backends: registry, security, backgroundRefresh: false, maxConcurrent: 1 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const good = await request(port, 'model-relay:local-asr:whisper-small', 'good');
    assert.strictEqual(good.status, 200, JSON.stringify(good.body));
    assert.strictEqual(good.body.response.model, 'local-asr:whisper-small');
    assert.strictEqual(runs, 1);
    const auto = await request(port, 'model-relay:local-asr:auto', 'auto-empty-default');
    assert.strictEqual(auto.status, 200, JSON.stringify(auto.body));
    assert.strictEqual(auto.body.response.model, 'local-asr:whisper-small');
    const slug = await request(port, 'whisper-small', 'plain-slug', { provider: 'local-asr' });
    assert.strictEqual(slug.status, 200, JSON.stringify(slug.body));
    assert.strictEqual(slug.body.response.model, 'local-asr:whisper-small');
    const providerOnly = await request(port, undefined, 'provider-only', { provider: 'local-asr' });
    assert.strictEqual(providerOnly.status, 200, JSON.stringify(providerOnly.body));
    assert.strictEqual(providerOnly.body.response.model, 'local-asr:whisper-small');
    assert.strictEqual(runs, 4);
    const unavailable = await request(port, 'model-relay:local-asr:qwen3-asr-0.6b', 'unconfigured');
    assert.strictEqual(unavailable.status, 503);
    assert.strictEqual(runs, 4);
    const images = JSON.parse(env.AI_MODEL_RELAY_ASR_LEGACY_IMAGES);
    images['whisper-small'].validated_image = `sha256:${'b'.repeat(64)}`;
    env.AI_MODEL_RELAY_ASR_LEGACY_IMAGES = JSON.stringify(images);
    process.env.AI_MODEL_RELAY_ASR_LEGACY_IMAGES = env.AI_MODEL_RELAY_ASR_LEGACY_IMAGES;
    const invalidEvidence = await request(port, 'model-relay:local-asr:whisper-small', 'bad-evidence');
    assert.strictEqual(invalidEvidence.status, 503);
    assert.strictEqual(runs, 4);
  } finally {
    await new Promise(resolve => server.close(resolve));
    securityModule.readState = originalReadState;
  }
  console.log('ASR sandbox registry and relay route tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });

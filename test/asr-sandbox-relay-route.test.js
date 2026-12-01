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
const SUBMIT = '/v1/relay/jobs/transcribe';
const CANCEL = `${SUBMIT}/cancel`;
const ORIGIN = 'http://127.0.0.1:8787';
const OTHER_ORIGIN = 'https://other.example';
const MODEL = 'model-relay:local-asr:whisper-small';

function envelope(id) {
  return { job_token: 'test-token', request_hash: `hash-${id}`, request_id: `asr-${id}` };
}

function post(port, route, payload, { origin = ORIGIN, token = 'paired-token' } = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request({ hostname: '127.0.0.1', port, path: route, method: 'POST',
      headers: { Origin: origin, 'X-Alorbach-Bridge-Token': token,
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => {
      let data = '';
      res.setEncoding('utf8'); res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
    });
    req.setTimeout(3000, () => req.destroy(new Error(`Timed out requesting ${route}`)));
    req.on('error', reject); req.end(body);
  });
}

function request(port, model, id, extra = {}) {
  return post(port, SUBMIT, { ...envelope(id), payload: audioPayload(model, 'media fixture', extra) });
}

function audioPayload(model, audio, extra = {}) {
  return { model, audio_base64: Buffer.from(audio).toString('base64'), language: 'de', ...extra };
}

function heldRun() {
  const control = {};
  control.result = new Promise(resolve => { control.finish = resolve; });
  return control;
}

async function waitFor(check) {
  const deadline = Date.now() + 2000;
  while (!check()) {
    assert(Date.now() < deadline, 'Timed out waiting for the queue or worker.');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

(async () => {
  const config = { default_model: 'whisper-small', models: [
    { id: 'whisper-small', provider: 'faster-whisper' },
    { id: 'qwen3-asr-0.6b', provider: 'qwen-asr' },
    { id: 'qwen3-forced-aligner-0.6b', provider: 'qwen-aligner' },
  ] };
  const image = `sha256:${'a'.repeat(64)}`;
  const entry = { provider: 'faster-whisper', image_id: image, validated_image: image,
    cuda_verified: true, word_timestamps_verified: true, cancellation_verified: true };
  const env = { AI_MODEL_RELAY_ASR_LEGACY_SANDBOX_ENABLED: '1', AI_MODEL_RELAY_ASR_DOCKER: process.execPath,
    AI_MODEL_RELAY_ASR_LEGACY_IMAGES: JSON.stringify({ 'whisper-small': entry }) };
  const validImages = env.AI_MODEL_RELAY_ASR_LEGACY_IMAGES;
  Object.assign(process.env, env);
  const asr = require('../src/asr');
  const securityModule = require('../src/security');
  const originalReadState = securityModule.readState;
  securityModule.readState = () => ({ asr: config });
  let runs = 0;
  let hostReady = true;
  const held = new Map();
  const runHost = heldRun();
  const adapter = createLegacyAsrSandbox({ env, createWorker: () => ({ async run(settings, session, input) {
    runs++;
    const chunks = [];
    for await (const chunk of input) chunks.push(chunk);
    const control = held.get(Buffer.concat(chunks).toString());
    if (control) {
      control.signal = session.signal;
      return control.result;
    }
    assert(session.signal);
    return { success: true, termination_confirmed: true, text: 'Hallo', language: settings.language,
      duration: 1, words: [{ word: 'Hallo', start: 0, end: 1 }] };
  } }) });
  const codex = {
    checkStatus: () => ({ success: true, message: 'test' }),
    capabilities: () => ({ success: true, bridge_features: {}, codex: {} }),
    models: () => ({ success: true, models: { text: [], image: [], audio: ['local-asr'] } }),
    // Use the real exported ASR status contract; only the GPU worker is fake.
    asrStatus: () => {
      const caps = asr.capabilities({ hardware: { checked: false } });
      return adapter.enabled() ? caps : { ...caps, ready: hostReady, host_ready: hostReady };
    },
    transcribe(payload, session) {
      if (adapter.enabled()) return adapter.transcribe(payload, config, session);
      const details = adapter.describeMigrated(config);
      const model = payload.model === 'local-asr' ? `local-asr:${config.default_model}` : payload.model;
      if (details[model]) return adapter.transcribe({ ...payload, model }, config, session);
      if (session.requestId !== 'asr-host' && session.requestId !== 'asr-mixed-host') return { success: true, response: { text: 'Host result' } };
      runHost.signal = session.signal;
      return runHost.result;
    },
  };
  const registry = createBackendRegistry({ codex, xai: { apiKey: 'cloud-fixture-key', baseUrl: 'https://fixture.invalid/v1',
    fetch: async (url) => {
      assert.strictEqual(url, 'https://fixture.invalid/v1/stt');
      return Response.json({ text: 'Cloud result', words: [{ word: 'Cloud', start: 0, end: 1 }] });
    },
  } });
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
  const pairings = { [ORIGIN]: { token: 'paired-token', paired_at: 'now' }, [OTHER_ORIGIN]: { token: 'paired-token', paired_at: 'now' } };
  const security = {
    MAX_BODY_BYTES: 12 * 1024 * 1024, createPairingCode: () => '123456', createToken: () => 'paired-token',
    getPairing: origin => pairings[origin] || null,
    getPairings: () => pairings,
    isLocalAddress: () => true, normalizeOrigin: origin => { try { return new URL(origin).origin; } catch { return ''; } },
    removePairing() {}, savePairing() {}, validateBridgeToken: (origin, token) => !!token && pairings[origin]?.token === token,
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
    for (const [field, value] of Object.entries({ request_id: 123, job_token: { token: 'not-signed' }, request_hash: ['not-signed'] })) {
      const malformed = await post(port, SUBMIT, { ...envelope('malformed'), [field]: value, payload: audioPayload(MODEL, 'media fixture') });
      assert.strictEqual(malformed.status, 400, field);
      assert.strictEqual(malformed.body.category, 'validation');
    }
    assert.strictEqual(runs, 4);
    assert.strictEqual(server.jobManager.snapshot().queued_count, 0);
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
    env.AI_MODEL_RELAY_ASR_LEGACY_IMAGES = process.env.AI_MODEL_RELAY_ASR_LEGACY_IMAGES = validImages;

    const manager = server.jobManager;
    const active = envelope('running');
    const activeWorker = heldRun();
    held.set('running', activeWorker);
    const running = post(port, SUBMIT, { ...active, payload: audioPayload(MODEL, 'running') });
    await waitFor(() => activeWorker.signal);
    const queuedIdentity = { ...active, job_token: 'queued-token' };
    const queued = post(port, SUBMIT, { ...queuedIdentity, payload: audioPayload(MODEL, 'queued') });
    await waitFor(() => manager.queue.length === 1);

    assert.strictEqual((await post(port, CANCEL, active, { token: '' })).status, 403);
    assert.strictEqual((await post(port, `${CANCEL}?bridge_token=paired-token`, active, { token: '' })).status, 400);
    assert.strictEqual((await post(port, CANCEL, null)).status, 400);
    assert.strictEqual((await post(port, CANCEL, active, { origin: OTHER_ORIGIN })).status, 404);
    assert.strictEqual((await post(port, CANCEL, { ...active, request_hash: 'incorrect' })).status, 404);
    assert.strictEqual((await post(port, CANCEL, { ...active, job_token: 'incorrect' })).status, 404);
    pairings[ORIGIN].token = 'replacement-token';
    assert.strictEqual((await post(port, CANCEL, active, { token: 'replacement-token' })).status, 404);
    assert.strictEqual((await post(port, CANCEL, active)).status, 403);
    pairings[ORIGIN].token = 'paired-token';
    assert.strictEqual(activeWorker.signal.aborted, false);

    const queuedCancel = await post(port, CANCEL, queuedIdentity);
    assert.deepStrictEqual(queuedCancel, { status: 200, body: { success: true, request_id: active.request_id, status: 'cancelled' } });
    assert.strictEqual((await queued).status, 409);
    assert.strictEqual(activeWorker.signal.aborted, false);
    assert.strictEqual(runs, 5);
    assert.strictEqual((await post(port, CANCEL, queuedIdentity)).status, 404);

    const duplicateOne = request(port, MODEL, 'duplicate');
    const duplicateTwo = request(port, MODEL, 'duplicate');
    await waitFor(() => manager.queue.length === 2);
    assert.strictEqual((await post(port, CANCEL, envelope('duplicate'))).status, 404);
    assert.strictEqual(manager.queue.length, 2);

    let abortEvents = 0;
    activeWorker.signal.addEventListener('abort', () => { abortEvents++; });
    const [runningCancel, retry] = await Promise.all([post(port, CANCEL, active), post(port, CANCEL, active)]);
    assert.deepStrictEqual(runningCancel, { status: 200, body: { success: true, request_id: active.request_id, status: 'cancelling' } });
    assert.deepStrictEqual(retry, runningCancel);
    assert.strictEqual((await post(port, CANCEL, active, { origin: OTHER_ORIGIN })).status, 404);
    assert.strictEqual((await post(port, CANCEL, { ...active, job_token: 'incorrect' })).status, 404);
    assert.strictEqual(abortEvents, 1);
    assert.strictEqual(activeWorker.signal.aborted, true);
    assert.strictEqual(manager.snapshot().active[0].status, 'cancelling');
    assert.strictEqual(manager.queue.length, 2);
    activeWorker.finish({ success: false, code: 'asr_cancelled', termination_confirmed: true });
    const runningResult = await running;
    assert.strictEqual(runningResult.status, 409);
    assert.strictEqual(runningResult.body.termination_confirmed, true);
    assert.strictEqual((await post(port, CANCEL, active)).status, 404);
    assert.strictEqual((await duplicateOne).status, 200);
    assert.strictEqual((await duplicateTwo).status, 200);

    // Keep host and cloud dispatch and response shapes while permitting queued local host cancellation.
    env.AI_MODEL_RELAY_ASR_LEGACY_SANDBOX_ENABLED = process.env.AI_MODEL_RELAY_ASR_LEGACY_SANDBOX_ENABLED = '0';
    const host = request(port, MODEL, 'host');
    await waitFor(() => runHost.signal);
    const queuedHost = request(port, MODEL, 'queued-host');
    const cloud = request(port, 'model-relay:xai:stt', 'cloud');
    const legacy = post(port, '/v1/transcribe', { ...envelope('legacy'), payload: audioPayload('local-asr', 'legacy') });
    await waitFor(() => manager.queue.length === 3);
    assert.strictEqual((await post(port, CANCEL, envelope('cloud'))).status, 404);
    assert.strictEqual((await post(port, CANCEL, envelope('legacy'))).status, 404);
    const hostCancel = await post(port, CANCEL, envelope('host'));
    assert.strictEqual(hostCancel.status, 409);
    assert.strictEqual(hostCancel.body.code, 'local_asr_running_cancel_unavailable');
    assert.strictEqual(runHost.signal.aborted, false);
    assert.strictEqual((await post(port, CANCEL, envelope('queued-host'))).body.status, 'cancelled');
    assert.strictEqual((await queuedHost).status, 409);
    const hostResult = { success: true, response: { text: 'Host result' } };
    runHost.finish(hostResult);
    assert.deepStrictEqual(await host, { status: 200, body: hostResult });
    assert.deepStrictEqual(await legacy, { status: 200, body: hostResult });
    const cloudResult = await cloud;
    assert.strictEqual(cloudResult.status, 200);
    assert.strictEqual(cloudResult.body.response.text, 'Cloud result');
    assert.strictEqual(cloudResult.body.response.provider_details.cloud, true);

    const medium = 'local-asr:whisper-medium';
    const mediumRelay = 'model-relay:local-asr:whisper-medium';
    const autoModel = 'model-relay:local-asr:auto';
    const qwenModel = 'model-relay:local-asr:qwen3-asr-0.6b';
    config.models.push({ id: 'whisper-medium', provider: 'faster-whisper' });
    env.AI_MODEL_RELAY_ASR_WHISPER_SMALL_SANDBOX = process.env.AI_MODEL_RELAY_ASR_WHISPER_SMALL_SANDBOX = '1';
    config.default_model = 'whisper-small';
    assert.strictEqual(registry.resolve('transcribe', { model: mediumRelay }).capabilities.sandbox, undefined);
    assert.strictEqual(registry.resolve('transcribe', { model: qwenModel }).capabilities.sandbox, undefined);

    const alignerFlag = 'AI_MODEL_RELAY_ASR_QWEN_ALIGNER_06B_SANDBOX';
    const alignerModel = 'local-asr:qwen3-forced-aligner-0.6b';
    env[alignerFlag] = process.env[alignerFlag] = '1';
    const alignerPayload = audioPayload(alignerModel, 'fixture', { reference_text: 'Fixture' });
    assert.strictEqual(registry.resolve('transcribe', alignerPayload).error.code, 'backend_unavailable');
    assert.strictEqual((await asr.transcribe(alignerPayload)).code, 'asr_sandbox_model_not_validated');
    assert.strictEqual(codex.asrStatus().model_details[alignerModel].verification_source, 'inference_cancellation_pending');
    env[alignerFlag] = process.env[alignerFlag] = '0';
    assert.strictEqual(registry.models().find(entry => entry.id === MODEL).configured, true);
    assert.strictEqual(registry.models().find(entry => entry.id === mediumRelay).sandbox, undefined);
    hostReady = false;
    assert.strictEqual(registry.resolve('transcribe', { model: qwenModel }).error.code, 'backend_unavailable');
    const qwenFlag = 'AI_MODEL_RELAY_ASR_QWEN_06B_SANDBOX';
    const qwenId = 'local-asr:qwen3-asr-0.6b';
    env[qwenFlag] = process.env[qwenFlag] = '1';
    assert.strictEqual(registry.resolve('transcribe', { model: qwenModel }).capabilities.sandbox, true);
    const qwenProfile = codex.asrStatus().model_details[qwenId];
    assert.strictEqual(qwenProfile.configured, true);
    assert.strictEqual(qwenProfile.verification_source, 'shared_gpu_queue');
    const relayQwen = await request(port, qwenModel, 'scoped-qwen');
    const legacyQwen = await post(port, '/v1/transcribe', {
      ...envelope('scoped-legacy-qwen'), payload: audioPayload(qwenId, 'fixture', { duration_seconds: 2 }),
    });
    for (const response of [relayQwen, legacyQwen]) {
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.body.response.model, qwenId);
      assert.deepStrictEqual(response.body.response.provider_details, {
        asr_provider: 'qwen-asr', language: 'de', device: 'cuda', compute_type: 'bfloat16', sandbox: true,
        image_id: 'sha256:8354f11a90e197a88864ae3b099d9cdbb0fadae00fd7749a464c74dc22e9163e',
      });
    }
    assert.strictEqual(legacyQwen.body.response.duration_seconds, 2);
    assert.strictEqual((await request(port, MODEL, 'scoped-small')).body.response.provider_details.sandbox, true);
    env.AI_MODEL_RELAY_ASR_DOCKER = process.env.AI_MODEL_RELAY_ASR_DOCKER = '';
    assert.strictEqual((await request(port, MODEL, 'scoped-unconfigured')).status, 503);
    // The real ASR entry point rejects both explicit and saved-default routing
    // with an unconfigured sandbox, before calling any host runtime.
    for (const model of ['codex-local:audio:whisper-small', 'local-asr', qwenId]) {
      const direct = await asr.transcribe(audioPayload(model, 'fixture'));
      assert.strictEqual(direct.code, 'asr_operator_configuration_required');
    }
    env.AI_MODEL_RELAY_ASR_DOCKER = process.env.AI_MODEL_RELAY_ASR_DOCKER = process.execPath;
    env[qwenFlag] = process.env[qwenFlag] = '0';
    env.AI_MODEL_RELAY_ASR_WHISPER_MEDIUM_SANDBOX = process.env.AI_MODEL_RELAY_ASR_WHISPER_MEDIUM_SANDBOX = '1';
    const legacyScoped = await post(port, '/v1/transcribe', { ...envelope('scoped-medium'), payload: audioPayload(medium, 'fixture') });
    assert.strictEqual(legacyScoped.body.response.model, medium);
    assert.strictEqual(legacyScoped.body.response.provider_details.sandbox, true);
    assert.strictEqual((await request(port, 'model-relay:xai:stt', 'mixed-cloud')).body.response.text, 'Cloud result');

    hostReady = true;
    const mixedHost = heldRun();
    runHost.result = mixedHost.result;
    delete runHost.signal;
    const activeHost = request(port, qwenModel, 'mixed-host');
    await waitFor(() => runHost.signal);
    assert.strictEqual((await post(port, CANCEL, envelope('mixed-host'))).body.code, 'local_asr_running_cancel_unavailable');
    const scopedWorker = heldRun();
    held.set('scoped-running', scopedWorker);
    const scopedRunning = post(port, SUBMIT, { ...envelope('scoped-running'), payload: audioPayload(autoModel, 'scoped-running') });
    await waitFor(() => manager.queue.length === 1);
    config.default_model = 'qwen3-asr-0.6b';
    mixedHost.finish(hostResult);
    assert.deepStrictEqual(await activeHost, { status: 200, body: hostResult });
    await waitFor(() => scopedWorker.signal);
    assert.strictEqual((await post(port, CANCEL, envelope('scoped-running'))).body.status, 'cancelling');
    assert.strictEqual(scopedWorker.signal.aborted, true);
    scopedWorker.finish({ success: false, code: 'asr_cancelled', termination_confirmed: true });
    assert.strictEqual((await scopedRunning).status, 409);

    env.AI_MODEL_RELAY_ASR_LEGACY_SANDBOX_ENABLED = process.env.AI_MODEL_RELAY_ASR_LEGACY_SANDBOX_ENABLED = '1';
    const uncertainWorker = heldRun();
    held.set('uncertain', uncertainWorker);
    const uncertain = post(port, SUBMIT, { ...envelope('uncertain'), payload: audioPayload(MODEL, 'uncertain') });
    await waitFor(() => uncertainWorker.signal);
    const queuedUnderQuarantine = request(port, MODEL, 'after-uncertain');
    await waitFor(() => manager.queue.length === 1);
    const queuedAtQuarantine = manager.queue[0];
    assert.strictEqual((await post(port, CANCEL, envelope('uncertain'))).body.status, 'cancelling');
    uncertainWorker.finish({ success: false, termination_confirmed: false });
    const uncertainty = await uncertain;
    assert.strictEqual(uncertainty.body.quarantined, true);
    assert.strictEqual(manager.snapshot().active[0].status, 'quarantined');
    assert.strictEqual((await post(port, CANCEL, envelope('uncertain'))).status, 404);
    assert.strictEqual(queuedAtQuarantine.status, 'queued');
    assert.strictEqual((await post(port, CANCEL, envelope('after-uncertain'))).body.status, 'cancelled');
    assert.strictEqual((await queuedUnderQuarantine).status, 409);
    assert.strictEqual(manager.snapshot().active[0].status, 'quarantined');
  } finally {
    await new Promise(resolve => server.close(resolve));
    securityModule.readState = originalReadState;
  }
  console.log('ASR sandbox registry and relay route tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });

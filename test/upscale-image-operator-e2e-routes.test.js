'use strict';

const assert = require('node:assert/strict');
const { spawn: startChild } = require('node:child_process');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const imageRoutes = require('../src/upscale-image-routes');
const { OPERATOR_IMAGE_UPSCALE_PATH, operatorImageUpscaleConfigFromEnv } = require('../src/upscale-image-e2e');
const { CANDIDATE_IMAGE_ID, CANDIDATE_WORKER_SHA256, PROFILES } = require('../src/upscale-image-sandbox');
const candidateWorker = require('../src/upscale-image-worker');
const { CANCELLATION_FIXTURE_SHA256, CANCELLATION_WORKER, CANCELLATION_WORKER_SHA256, CANCELLATION_SETTINGS } = require('../src/upscale-image-cancellation');
const { runImageCancellationAcceptance } = require('../scripts/upscale-image-cancellation-acceptance');
const { png, payload } = require('../scripts/upscale-image-acceptance');

const publicUpscale = '/v1/relay/jobs/upscale';
const operatorPath = OPERATOR_IMAGE_UPSCALE_PATH;
const origin = 'https://operator-image.example';
const foreignOrigin = 'https://foreign-image.example';
const ownerToken = 'fixture-operator-pairing-token';
const otherToken = 'fixture-other-pairing-token';
const digest = value => createHash('sha256').update(value).digest('hex');
const startupConfig = { enabled: true, origin, tokenSha256: digest(ownerToken), dockerExecutable: process.execPath };
const cancellationConfig = { ...startupConfig, cancellationProbe: true };
const modelId = name => `model-relay:local-upscale:${name}`;
const firstForward = 'relay-image-cancellation-v1:cuda-first-forward-barrier\n';
const inferenceEnded = 'relay-image-cancellation-v1:inference-ended\n';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function resultFrame(settings, weightChecksum) {
  const { width, height } = settings.output_print;
  const bytes = png(width, height);
  const metadata = Buffer.from(JSON.stringify({ success: true,
    output: { width, height, byte_size: bytes.length, mime_type: 'image/png', checksum: digest(bytes) },
    provenance: { model_id: settings.model, native_scale: settings.scale, weight_checksum: weightChecksum,
      tile: 128, precision: 'fp16', downsampler: 'none', cuda_device: 'synthetic-only' },
  }));
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(metadata.length);
  return Buffer.concat([prefix, metadata, bytes]);
}

async function harness(config, useStartup = false) {
  let savedToken = ownerToken, hostCalls = 0;
  const isCancellation = config?.cancellationProbe === true;
  const worker = { calls: [], inputs: [], hold: null, wrongImage: false, wrongWeight: false, autoProgress: false };
  const spawn = (exe, args) => {
    assert.equal(exe, process.execPath);
    worker.calls.push(args);
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const done = (output = '', exit = 0) => { child.stdout.end(output); child.emit('close', exit); };
    child.kill = () => {
      setImmediate(() => {
        if (worker.lateInferenceEnd && args[3] === 'start') child.stderr.write(inferenceEnded);
        done('', 1);
      });
      // The local attach CLI can close independently of the unsuccessful signal request.
      return !(worker.rejectAttachSignalRequest && args[3] === 'start');
    };
    setImmediate(() => {
      const [, , noun, action] = args;
      if (noun === 'image' && action === 'inspect') {
        assert.ok(args.includes(CANDIDATE_IMAGE_ID));
        done(worker.wrongImage ? 'sha256:' + '0'.repeat(64) : CANDIDATE_IMAGE_ID);
      } else if (action === 'create') {
        assert.equal(args.at(-3), CANDIDATE_IMAGE_ID);
        assert.equal(args.at(-1), isCancellation ? CANCELLATION_WORKER : candidateWorker);
        assert.equal(digest(args.at(-1)), isCancellation ? CANCELLATION_WORKER_SHA256 : CANDIDATE_WORKER_SHA256);
        assert.equal(args[args.indexOf('--pull') + 1], 'never');
        assert.equal(args[args.indexOf('--network') + 1], 'none');
        done('1'.repeat(64));
      } else if (action === 'start') {
        const parts = [];
        child.stdin.on('data', chunk => parts.push(chunk));
        child.stdin.on('end', () => {
          const frame = Buffer.concat(parts), end = 4 + frame.readUInt32BE(0);
          const settings = JSON.parse(frame.subarray(4, end));
          worker.inputs.push(settings);
          assert.deepEqual(frame.subarray(end), isCancellation ? png(1024, 1024) : png());
          worker.writeDiagnostic = text => child.stderr.write(text);
          worker.writeOutput = bytes => child.stdout.write(bytes);
          if (worker.autoProgress) worker.writeDiagnostic(firstForward);
          if (worker.failureDiagnostic) {
            child.stderr.write(worker.failureDiagnostic.slice(0, 17));
            child.stderr.write(worker.failureDiagnostic.slice(17));
            done('', 1); return;
          }
          if (worker.hold) { worker.hold.resolve(); return; }
          done(resultFrame(settings, worker.wrongWeight ? '0'.repeat(64) : PROFILES[settings.model].checksum));
        });
      } else if (action === 'inspect') {
        done(JSON.stringify({ Running: false, Status: 'exited', ExitCode: 0, OOMKilled: false }));
      } else {
        assert.ok(['ls', 'rm'].includes(action));
        if (action === 'rm' && worker.cleanupGate) void worker.cleanupGate.promise.then(() => done());
        else done();
      }
    });
    return child;
  };

  const dependencies = { spawn, gpuPreflight: ({ minimumFreeMiB }) => { assert.equal(minimumFreeMiB, 6144); return null; } };
  const serverPath = require.resolve('../src/server');
  const isolated = new Module(serverPath, module);
  isolated.filename = serverPath;
  isolated.paths = Module._nodeModulePaths(path.dirname(serverPath));
  isolated.require = name => {
    if (name === './upscale-image-routes') return { ...imageRoutes,
      createOperatorImageUpscaleRoutes: options => imageRoutes.createOperatorImageUpscaleRoutes(options, dependencies),
    };
    if (name === './temp-debug-logs') return { resetTempDebugLogs() {} };
    return Module.prototype.require.call(isolated, name);
  };
  isolated._compile(readFileSync(serverPath, 'utf8'), serverPath);
  const security = {
    MAX_BODY_BYTES: 12 * 1024 ** 2,
    isLocalAddress: req => req.socket.remoteAddress === '127.0.0.1',
    normalizeOrigin(value) { try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) ? url.origin : ''; } catch { return ''; } },
    getPairing(value) { return value === origin && savedToken ? { token: savedToken } : value === foreignOrigin ? { token: ownerToken } : null; },
    validateBridgeToken(value, token) { return this.getPairing(value)?.token === token || (value === origin && token === otherToken); },
  };
  const options = { operatorImageUpscaleE2e: config, security, backgroundRefresh: false,
    statusCache: { sync() {} }, renderCapabilities: { snapshot: async () => ({ success: true }) },
    relaySettings: { settings: () => ({ defaults: { upscale: modelId('realesrgan-x2plus') }, blender: {} }) },
    backends: { resolve: () => ({ driver: { id: 'local-upscale', label: 'Legacy host' } }),
      async run() { hostCalls++; return { success: true, response: { output: { width: 2, height: 2 } },
        artifact: { mime_type: 'image/png', bytes: Buffer.from('legacy') } }; },
    },
  };
  const server = useStartup ? (await isolated.exports.startServer({ ...options, port: '0', persistPairingFailures: false,
    renderUploads: {}, blenderSandbox: {}, remotionSandbox: {}, encodeSandbox: {}, asrSandbox: {}, upscaleSandbox: {}, imageUpscaleSandbox: {},
    operatorRemotionGpuProbe: false, operatorAsrGpuProbe: false, operatorImageUpscaleGpuProbe: false, operatorMediaGpuProbes: false,
  })).server : isolated.exports.createServer(options);
  if (!useStartup) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  function call(target, body = Buffer.alloc(0), { method = 'POST', requestOrigin = origin, token = ownerToken, headers = {} } = {}) {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: target, method,
        headers: { Origin: requestOrigin, 'X-Alorbach-Bridge-Token': token, 'Content-Type': 'application/json', 'Content-Length': bytes.length, ...headers },
      }, res => {
        const parts = [];
        res.on('data', chunk => parts.push(chunk));
        res.on('error', reject);
        res.on('end', () => { const data = Buffer.concat(parts); resolve({ status: res.statusCode, headers: res.headers,
          body: res.headers['content-type'] === 'image/png' ? data : JSON.parse(data.toString() || '{}') }); });
      });
      req.on('error', reject);
      req.end(bytes);
    });
  }

  function signed(requestId, model = modelId('realesrgan-x2plus'), { target = operatorPath, ...options } = {}) {
    const { source_bytes, source_mime_type, ...metadata } = payload(PROFILES[model]?.scale || 2);
    return call(target, options.bytes || source_bytes, { ...options, headers: { 'Content-Type': source_mime_type,
      'X-Alorbach-Request-Id': requestId, 'X-Alorbach-Job-Token': 'signed-fixture', 'X-Alorbach-Request-Hash': 'hash-fixture',
      'X-Alorbach-Upscale-Payload': Buffer.from(JSON.stringify({ ...metadata, model, ...options.metadata })).toString('base64url'),
      ...options.headers,
    } });
  }

  return { server, call, signed, worker, get hostCalls() { return hostCalls; },
    setPairing: token => { savedToken = token; }, close: () => server.prepareShutdown() };
}

test('operator image HTTP scope is default-off and cannot borrow public serving evidence', { timeout: 5000 }, async () => {
  assert.equal(operatorImageUpscaleConfigFromEnv({}).enabled, false);
  assert.deepEqual(operatorImageUpscaleConfigFromEnv({ AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E: '1',
    AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E_ORIGIN: origin,
    AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E_TOKEN_SHA256: digest(ownerToken),
    AI_MODEL_RELAY_IMAGE_UPSCALE_DOCKER: process.execPath }), { ...startupConfig, cancellationProbe: false, apisrTestAccepted: false });
  for (const config of [undefined, { ...startupConfig, enabled: '1' }, { ...startupConfig, origin: origin + '/' },
    { ...startupConfig, tokenSha256: ownerToken }]) {
    const h = await harness(config);
    try {
      const result = await h.signed('attempt', undefined, { headers: { 'X-Operator-E2E': '1' },
        metadata: { enabled: true, operator_test: true, cuda_verified: true, owner_binding_verified: true } });
      assert.equal(result.status, 404);
      assert.equal((await h.call(operatorPath, undefined, { method: 'OPTIONS', token: '' })).status, 404);
      assert.equal(h.hostCalls, 0);
      assert.equal(h.worker.calls.length, 0);
    } finally { await h.close(); }
  }
});

test('operator image startup snapshots the environment and shutdown awaits worker cleanup', { timeout: 5000 }, async () => {
  const environment = { AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E: '1',
    AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E_ORIGIN: origin,
    AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E_TOKEN_SHA256: digest(ownerToken),
    AI_MODEL_RELAY_IMAGE_UPSCALE_DOCKER: process.execPath,
  };
  const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  let h;
  try {
    Object.assign(process.env, environment);
    h = await harness(undefined, true);
    process.env.AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E = '0';
    process.env.AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E_TOKEN_SHA256 = digest(otherToken);

    h.worker.hold = deferred();
    const active = h.signed('shutdown-image');
    await h.worker.hold.promise;
    await h.server.waitForCleanup();
    assert.ok(h.worker.calls.some(args => args[3] === 'rm'));
    assert.equal(h.server.jobManager.running.size, 0);
    const cancelled = await active;
    assert.equal(cancelled.status, 409);
    assert.equal(cancelled.body.termination_confirmed, true);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await h?.close();
  }
});

test('operator image HTTP uses exact candidate pins with live pairing, private artifacts and no model fallthrough', { timeout: 5000 }, async () => {
  const h = await harness(startupConfig);
  try {
    const preflight = await h.call(operatorPath, undefined, { method: 'OPTIONS', token: '' });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], origin);
    assert.equal((await h.call(operatorPath, undefined, { method: 'OPTIONS', requestOrigin: foreignOrigin, token: '' })).status, 403);
    for (const options of [{ token: '' }, { token: otherToken }, { requestOrigin: foreignOrigin }, { requestOrigin: origin + '/' }]) {
      assert.equal((await h.signed('wrong-owner', undefined, options)).status, 403);
    }
    assert.equal((await h.signed('query-token', undefined, { target: operatorPath + '?bridge_token=' + ownerToken, token: '' })).status, 400);
    assert.equal((await h.signed('normalized', undefined, { target: operatorPath + '/../../jobs/upscale' })).status, 400);
    assert.equal((await h.signed('absolute-normalized', undefined, { target: 'http://127.0.0.1' + operatorPath + '/../../jobs/upscale' })).status, 400);
    assert.equal((await h.call(operatorPath, {}, { headers: { Prefer: 'respond-async' } })).status, 400);
    assert.equal((await h.signed('legacy-should-not-run', modelId('drct-classical-x2'))).status, 503);
    const restricted = await h.signed('restricted-should-not-run', modelId('apisr-anime-x2'));
    assert.equal(restricted.status, 503);
    assert.equal(restricted.body.code, 'local_upscale_restriction_acknowledgement_required');
    assert.equal((await h.signed('legacy-should-not-run', 'constructor')).status, 503);
    assert.equal((await h.signed('explicit-model', '', { metadata: { model: undefined } })).status, 400);
    assert.equal(h.hostCalls, 0);
    assert.equal(h.worker.calls.length, 0);

    h.worker.wrongImage = true;
    const missing = await h.signed('wrong-image');
    assert.equal(missing.body.code, 'local_upscale_candidate_image_unavailable');
    assert.equal(h.worker.inputs.length, 0);
    h.worker.wrongImage = false;
    h.worker.wrongWeight = true;
    const mismatch = await h.signed('wrong-weight');
    assert.equal(mismatch.body.code, 'local_upscale_manifest_invalid');
    assert.equal((await h.call(`${operatorPath}/wrong-weight/artifact`, undefined, { method: 'GET' })).status, 404);
    h.worker.wrongWeight = false;

    const expected = ['realesrgan-x2plus', 'realesrgan-x4plus', 'drct-classical-x4', 'hat-s-classical-x4',
      'swinir-classical-x2', 'hat-s-classical-x2'].map(modelId);
    for (const model of expected) {
      const id = 'checks/' + model;
      const accepted = await h.signed(id, model, { metadata: { weight_sha256: 'untrusted', image_id: 'untrusted', worker_sha256: 'untrusted' } });
      assert.equal(accepted.status, 200);
      assert.equal(accepted.body.image_id, CANDIDATE_IMAGE_ID);
      assert.equal(accepted.body.worker_sha256, CANDIDATE_WORKER_SHA256);
      assert.equal(accepted.body.operator_test, true);
      assert.equal(accepted.body.publication_approved, false);
      assert.equal(accepted.body.response.provenance.weight_checksum, PROFILES[model].checksum);
      assert.equal(accepted.body.gateway_completion.job_token, 'signed-fixture');
      assert.equal(accepted.body.gateway_completion.request_hash, 'hash-fixture');
      assert.ok(accepted.body.artifact_url.startsWith(operatorPath + '/'));
      assert.equal((await h.call(accepted.body.artifact_url, undefined, { method: 'GET', token: otherToken })).status, 403);
      assert.equal((await h.call(accepted.body.artifact_url, undefined, { method: 'GET', requestOrigin: foreignOrigin })).status, 403);
      assert.equal((await h.call(`/v1/relay/jobs/${encodeURIComponent(id)}/artifact`, undefined, { method: 'GET' })).status, 404);
      assert.equal(h.server.jobManager.artifactByRequestId(id, origin), null);
      const artifact = await h.call(accepted.body.artifact_url, undefined, { method: 'GET' });
      assert.equal(artifact.status, 200);
      assert.equal(digest(artifact.body), accepted.body.response.output.checksum);
      h.setPairing(otherToken);
      assert.equal((await h.call(accepted.body.artifact_url, undefined, { method: 'GET' })).status, 403);
      assert.equal((await h.signed('rotated', model, { token: otherToken })).status, 403);
      h.setPairing(ownerToken);
    }
    assert.deepEqual(h.worker.inputs.slice(1).map(item => item.model), expected);
    assert.equal(h.worker.inputs.some(item => Object.hasOwn(item, 'weight_sha256')), false);
    assert.equal(h.hostCalls, 0);
    h.worker.failureDiagnostic = 'raw private path\n{"state":"failed_closed","error_class":"OutOfMemoryError"}\n';
    const diagnosed = await h.signed('operator-diagnostic', modelId('swinir-classical-x2'));
    assert.equal(diagnosed.status, 503);
    assert.equal(diagnosed.body.operator_failure_class, 'out_of_memory_error');
    assert.equal(JSON.stringify(diagnosed.body).includes('private path'), false);
    h.worker.failureDiagnostic = '{"state":"failed_closed","error_class":"secret-path"}\n';
    const unknown = await h.signed('operator-unknown-diagnostic', modelId('hat-s-classical-x2'));
    assert.equal(unknown.body.operator_failure_class, 'other');
    assert.equal(JSON.stringify(unknown.body).includes('secret-path'), false);
    h.worker.failureDiagnostic = '';
    const legacy = await h.signed('public', modelId('drct-classical-x4'), { target: publicUpscale });
    assert.equal(legacy.status, 200);
    assert.equal(h.hostCalls, 1);
    const publicCapabilities = await h.call('/v1/relay/render/capabilities', undefined, { method: 'GET' });
    assert.equal(publicCapabilities.body.image_upscale_sandbox.operational, false);
    assert.equal(JSON.stringify(publicCapabilities.body).includes(CANDIDATE_IMAGE_ID), false);
  } finally { await h.close(); }
});

test('APISR test permission is pairing-scoped, temporary and does not enable public migration', { timeout: 5000 }, async () => {
  assert.equal(operatorImageUpscaleConfigFromEnv({ AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E_APISR_TEST_ACCEPTED: '1' }).apisrTestAccepted, true);
  const h = await harness({ ...startupConfig, apisrTestAccepted: true });
  try {
    const model = modelId('apisr-anime-x2');
    assert.equal((await h.signed('restricted-foreign', model, { token: otherToken })).status, 403);
    const result = await h.signed('restricted-operator', model);
    assert.equal(result.status, 200);
    assert.equal(result.body.operator_test, true);
    assert.equal(result.body.publication_approved, false);
    assert.equal(result.body.response.provenance.weight_checksum, PROFILES[model].checksum);
    const capability = await h.call('/v1/relay/render/capabilities', undefined, { method: 'GET' });
    assert.equal(capability.body.image_upscale_sandbox.operational, false);
    assert.equal(capability.body.image_upscale_sandbox.unmigrated_models.includes(model), true);
    assert.equal(h.hostCalls, 0);
  } finally { await h.close(); }
});

test('operator image cancellation is confined to its owner and the shared GPU queue', { timeout: 5000 }, async () => {
  const h = await harness(startupConfig);
  const release = deferred();
  const blocker = h.server.jobManager.enqueue({ type: 'other', resource: 'gpu' }, async () => {
    await release.promise;
    return { success: true, termination_confirmed: true };
  });
  try {
    const queued = h.signed('queued');
    for (let attempt = 0; attempt < 100 && !h.server.jobManager.queue.length; attempt++) await delay(2);
    assert.equal(h.server.jobManager.queue.length, 1);
    assert.equal((await h.call(publicUpscale + '/cancel', { request_id: 'queued' })).status, 404);
    assert.equal((await h.call(operatorPath + '/cancel', { request_id: 'queued' }, { token: otherToken })).status, 403);
    assert.equal((await h.call(operatorPath + '/cancel', { request_id: 'queued' })).status, 200);
    assert.equal((await queued).status, 409);
    assert.equal(h.worker.calls.length, 0);
    release.resolve();
    await blocker.promise;

    h.worker.hold = deferred();
    const active = h.signed('active');
    await h.worker.hold.promise;
    assert.equal((await h.call(operatorPath + '/cancel', { request_id: 'active' }, { requestOrigin: foreignOrigin })).status, 403);
    assert.equal((await h.call(operatorPath + '/cancel', { request_id: 'active' })).status, 200);
    const cancelled = await active;
    assert.equal(cancelled.status, 409);
    assert.equal(cancelled.body.termination_confirmed, true);
    assert.ok(h.worker.calls.some(args => args[3] === 'rm'));
    assert.equal((await h.call(operatorPath + '/active/artifact', undefined, { method: 'GET' })).status, 404);
    assert.equal(h.server.jobManager.running.size, 0);
  } finally {
    release.resolve();
    await h.close();
  }
});

const probeFixture = () => ({ bytes: png(1024, 1024), metadata: { ...CANCELLATION_SETTINGS, source_checksum: CANCELLATION_FIXTURE_SHA256 } });

test('cancellation test accepts only the pinned synthetic job and gates cancellation on worker markers', { timeout: 5000 }, async () => {
  assert.equal(operatorImageUpscaleConfigFromEnv({ AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_E2E_CANCELLATION: '1' }).cancellationProbe, true);
  const h = await harness(cancellationConfig);
  const { model } = CANCELLATION_SETTINGS;
  const cancellation = (request_id, require_cuda_forward_barrier = true) => h.call(`${operatorPath}/cancel`, { request_id, require_cuda_forward_barrier });
  const status = requestId => h.call(`${operatorPath}/${requestId}/status`, undefined, { method: 'GET' });
  try {
    assert.equal((await h.signed('wrong-model')).status, 503);
    assert.equal((await h.signed('wrong-fixture', model)).status, 400);
    const changed = probeFixture();
    changed.bytes[50] ^= 1;
    assert.equal((await h.signed('wrong-bytes', model, changed)).status, 400);
    const changedCrop = probeFixture();
    changedCrop.metadata.crop_pixels = { left: 1, top: 0, right: 1025, bottom: 1024, width: 1024, height: 1024 };
    assert.equal((await h.signed('wrong-crop', model, changedCrop)).status, 400);
    assert.equal(h.worker.calls.length, 0);

    const fixture = probeFixture();
    fixture.metadata.inference_phase = 'paused_after_first_cuda_forward';
    h.worker.hold = deferred();
    const active = h.signed('during-inference', model, fixture);
    await h.worker.hold.promise;
    assert.equal((await status('during-inference')).body.inference_phase, 'waiting');
    h.worker.writeDiagnostic('container started\ntile 1/64\n' + 'x'.repeat(140) + firstForward);
    assert.equal((await cancellation('during-inference')).status, 409);
    h.worker.writeDiagnostic(firstForward.slice(0, 24));
    assert.equal((await cancellation('during-inference')).status, 409);
    h.worker.writeDiagnostic(firstForward.slice(24));
    const observed = (await status('during-inference')).body;
    assert.equal(observed.status, 'running');
    assert.equal(observed.inference_phase, 'paused_after_first_cuda_forward');
    assert.equal(observed.worker_sha256, CANCELLATION_WORKER_SHA256);

    h.worker.cleanupGate = deferred();
    const accepted = await cancellation('during-inference');
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.local_job_id, observed.local_job_id);
    assert.equal(accepted.body.cuda_forward_barrier_observed, true);
    const cleaning = (await status('during-inference')).body;
    assert.equal(cleaning.status, 'cancelling');
    assert.equal(cleaning.termination_confirmed, false);
    h.worker.cleanupGate.resolve();
    const finished = await active;
    assert.equal(finished.status, 409);
    assert.equal(finished.body.cuda_forward_barrier_observed, true);
    assert.equal(finished.body.termination_confirmed, true);
    assert.equal(finished.body.local_job_id, observed.local_job_id);

    h.worker.hold = deferred();
    const encoding = h.signed('after-inference', model, probeFixture());
    await h.worker.hold.promise;
    h.worker.writeDiagnostic(firstForward + inferenceEnded + firstForward);
    assert.equal((await status('after-inference')).body.inference_phase, 'inference_ended');
    assert.equal((await cancellation('after-inference')).status, 409);
    assert.equal((await cancellation('after-inference', false)).status, 200);
    assert.equal((await encoding).body.cuda_forward_barrier_observed, undefined);

    h.worker.hold = deferred();
    const unexpectedOutput = h.signed('output-before-marker', model, probeFixture());
    await h.worker.hold.promise;
    h.worker.writeOutput(Buffer.from([0]));
    h.worker.writeDiagnostic(firstForward);
    assert.equal((await status('output-before-marker')).body.inference_phase, 'inference_ended');
    assert.equal((await cancellation('output-before-marker')).status, 409);
    assert.equal((await cancellation('output-before-marker', false)).status, 200);
    assert.equal((await unexpectedOutput).body.cuda_forward_barrier_observed, undefined);
  } finally {
    h.worker.cleanupGate?.resolve();
    await h.close();
  }
});

test('standalone image cancellation acceptance proves paired HTTP checks and cleanup with simulated worker markers', { timeout: 5000 }, async () => {
  const h = await harness(cancellationConfig);
  const settings = { port: h.server.address().port, origin, bridgeToken: ownerToken };
  try {
    h.worker.hold = deferred();
    h.worker.autoProgress = true;
    const report = await runImageCancellationAcceptance(settings, { windowMs: 1000 });
    assert.equal(report.state, 'passed');
    assert.equal(report.termination_confirmed, true);
    assert.equal(report.serving_evidence, false);
    assert.equal(report.cuda_forward_barrier_observed_at_cancel, true);
    assert.equal(report.attach_cli_signal_request_accepted, true);
    assert.equal(report.submission_terminal_status, 409);
    for (const action of ['submit', 'progress', 'cancel', 'artifact']) {
      assert.equal(report[`wrong_token_${action}_status`], 403);
      assert.equal(report[`wrong_origin_${action}_status`], 403);
    }
    assert.equal(report.public_cancel_status, 404);
    assert.equal(report.public_artifact_status, 404);
    assert.equal(report.owner_artifact_status, 404);
    assert.equal(h.hostCalls, 0);
    assert.ok(!JSON.stringify(report).includes(ownerToken));
    assert.ok(!JSON.stringify(report).includes(origin));

    h.worker.hold = deferred();
    h.worker.autoProgress = false;
    const noMarker = await runImageCancellationAcceptance(settings, { windowMs: 150 });
    assert.equal(noMarker.state, 'incomplete');
    assert.equal(noMarker.failure, 'inference_progress_unconfirmed');
    assert.equal(noMarker.cleanup_cancel_status, 200);
    assert.equal(noMarker.termination_confirmed, true);
    assert.equal(noMarker.cuda_forward_barrier_observed_at_cancel, undefined);

    h.worker.hold = deferred();
    h.worker.autoProgress = true;
    h.worker.lateInferenceEnd = true;
    const lateMarker = await runImageCancellationAcceptance(settings, { windowMs: 1000 });
    assert.equal(lateMarker.state, 'incomplete');
    assert.equal(lateMarker.failure, 'inference_cancel_completion_unverified');
    assert.equal(lateMarker.cuda_forward_barrier_observed_at_cancel, true);
    assert.equal(lateMarker.termination_confirmed, true);
    assert.equal(lateMarker.attach_cli_signal_request_accepted, undefined);
  } finally { await h.close(); }
});

test('a rejected attach CLI signal request cannot produce successful cancellation evidence', { timeout: 5000 }, async () => {
  const h = await harness(cancellationConfig);
  try {
    h.worker.hold = deferred();
    h.worker.autoProgress = true;
    h.worker.rejectAttachSignalRequest = true;
    const report = await runImageCancellationAcceptance({ port: h.server.address().port, origin, bridgeToken: ownerToken }, { windowMs: 1000 });
    assert.equal(report.owner_cancel_status, 200);
    assert.equal(report.cuda_forward_barrier_observed_at_cancel, true);
    assert.equal(report.termination_confirmed, true);
    assert.ok(h.worker.calls.some(args => args[3] === 'rm'));
    assert.equal(report.state, 'incomplete');
    assert.equal(report.failure, 'inference_cancel_completion_unverified');
    assert.equal(report.attach_cli_signal_request_accepted, undefined);
  } finally { await h.close(); }
});

test('closing the acceptance control pipe cancels the scoped request without claiming observed CUDA progress', { timeout: 5000 }, async () => {
  const h = await harness(cancellationConfig);
  h.worker.hold = deferred();
  const child = startChild(process.execPath, [require.resolve('../scripts/upscale-image-cancellation-acceptance')], { windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const output = [];
  const completion = new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => output.push(chunk));
    child.stderr.resume();
    child.once('error', reject);
    child.once('close', resolve);
  });
  try {
    child.stdin.write(JSON.stringify({ port: h.server.address().port, origin, bridgeToken: ownerToken }) + '\n');
    await Promise.race([h.worker.hold.promise, completion.then(() => { throw new Error('Acceptance client exited before worker launch'); })]);
    child.stdin.end();
    assert.equal(await completion, 1);
    const report = JSON.parse(Buffer.concat(output));
    assert.equal(report.state, 'incomplete');
    assert.equal(report.termination_confirmed, true);
    assert.equal(report.cleanup_cancel_status, 200);
    assert.equal(report.cuda_forward_barrier_observed_at_cancel, undefined);
  } finally {
    child.kill();
    await h.close();
  }
});

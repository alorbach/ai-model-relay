'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { spawn: spawnClient } = require('node:child_process');
const { test } = require('node:test');
const { createUpscaleRoutes, upscaleConfigFromEnv, UPSCALE_PREFIX: PUBLIC } = require('../src/upscale-coordinator-routes');
const { EXPERIMENT_IMAGE, MAX_INPUT_BYTES } = require('../src/upscale-video-sandbox');
const { OPERATOR_VIDEO_PREFIX: OPERATOR, OPERATOR_VIDEO_BARRIER_ENV, VIDEO_FAULT_CASES,
  VIDEO_ACCEPTANCE_FIXTURES, VIDEO_BARRIER_MARKER, VIDEO_BARRIER_PAUSED, VIDEO_BARRIER_WORKER_SHA256,
  VIDEO_OOM_CASE, VIDEO_OOM_WORKER_SHA256, VIDEO_OOM_MARKER, VIDEO_OOM_EXIT_CODE,
  observeVideoMarker } = require('../src/upscale-video-operator-acceptance');
const { createRenderUploadRoutes } = require('../src/render-upload-routes');
const { RenderStorageBudget } = require('../src/render-storage-budget');
const { JobManager } = require('../src/job-manager');
const { client } = require('../scripts/upscale-video-http-acceptance');
const { runFaultAcceptance, runVideoLifecycleAcceptance } = require('../scripts/upscale-video-fault-acceptance');
const { runFailureSession } = require('../scripts/build45-upscale-failure-acceptance');
const { OPERATOR_IMAGE_UPSCALE_PATH: IMAGE } = require('../src/upscale-image-e2e');
const { CANCELLATION_MODEL, CANCELLATION_PAUSED_PHASE, CANCELLATION_WORKER_SHA256, CANCELLATION_FIXTURE_SHA256 } = require('../src/upscale-image-cancellation');

const origin = 'https://paired.test';
const bridgeToken = 'paired-test-bridge-token';
const acceptanceToken = randomBytes(32).toString('hex');
const digest = value => createHash('sha256').update(value).digest('hex');
const output = Buffer.from('1a45dfa3' + '99'.repeat(150), 'hex');
const privateQueueDetail = 'PRIVATE-QUEUE-DIAGNOSTIC-NOT-FOR-EVIDENCE';

function mockImageCancellation(jobManager, mode, onAdmission) {
  let active;
  return async (req, res, url) => {
    const route = url.pathname;
    if (route !== IMAGE && !route.startsWith(IMAGE + '/')) return false;
    const send = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (req.headers.origin !== origin || req.headers['x-alorbach-bridge-token'] !== bridgeToken) {
      send(403, { success: false });
      return true;
    }
    if (req.method === 'POST' && route === IMAGE) {
      const requestId = req.headers['x-alorbach-request-id'];
      const parts = [];
      for await (const part of req) parts.push(part);
      assert.equal(digest(Buffer.concat(parts)), CANCELLATION_FIXTURE_SHA256);
      const job = jobManager.enqueue({ requestId, type: 'upscale', provider: 'local-upscale', resource: 'gpu', model: CANCELLATION_MODEL,
        origin, ownerHash: digest(bridgeToken) }, ({ signal }) => new Promise(resolve => {
        signal.addEventListener('abort', () => resolve({ success: false, category: 'cancelled', termination_confirmed: true }), { once: true });
      }));
      const identity = { request_id: requestId, local_job_id: job.id, worker_sha256: CANCELLATION_WORKER_SHA256 };
      active = { identity, terminal: false };
      onAdmission();
      if (mode === 'lose-admission') res.destroy();
      await job.promise;
      active.terminal = true;
      if (mode === 'lose-admission' || mode === 'lose-completion') res.destroy();
      else send(409, { ...identity, success: false, category: 'cancelled', termination_confirmed: true,
        ...(active.cancelledWithBarrier ? { cuda_forward_barrier_observed: true, attach_cli_signal_request_accepted: mode !== 'no-attach-ack' } : {}) });
    } else if (active && req.method === 'GET' && route === `${IMAGE}/${active.identity.request_id}/status`) {
      send(200, { ...active.identity, success: true, status: active.terminal ? 'cancelled' : 'running',
        inference_phase: ['wait-for-parent-abort', 'lose-admission'].includes(mode) ? 'waiting' : CANCELLATION_PAUSED_PHASE,
        termination_confirmed: active.terminal });
    } else if (active && req.method === 'POST' && route === IMAGE + '/cancel') {
      const parts = [];
      for await (const part of req) parts.push(part);
      const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
      assert.equal(body.request_id, active.identity.request_id);
      if (jobManager.cancelOwned(active.identity.local_job_id, { origin, ownerHash: digest(bridgeToken) })) {
        active.cancelledWithBarrier = body.require_cuda_forward_barrier === true;
        send(200, { ...active.identity, success: true, status: 'cancelling', cuda_forward_barrier_observed: active.cancelledWithBarrier });
      } else {
        send(404, { success: false });
      }
    } else if (active && mode === 'unexpected-artifact' && route === `${IMAGE}/${active.identity.request_id}/artifact`) {
      send(200, {});
    } else {
      send(404, { success: false });
    }
    return true;
  };
}

async function harness(t, { enabled = true, inventoryFailure = false, faultSession = '', loseVideoReceipt = false,
  lifecycle = false, barrierMode = 'complete', oomMode = 'confirmed', timeoutMs = lifecycle ? 12000 : 2000 } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'upscale-fault-'));
  const jobManager = new JobManager();
  const containers = new Map(), producerFixtures = [], inventories = [], verifiedStarts = [];
  let emitMarker;
  const markerReady = new Promise(resolve => { emitMarker = resolve; });
  const spawn = (_exe, raw) => {
    const args = raw.slice(2), operation = args[1];
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let closed = false;
    const end = (bytes = '', code = 0) => {
      if (closed) return;
      closed = true;
      child.stdout.end(bytes);
      child.stderr.end();
      child.emit('close', code);
    };
    child.kill = () => {
      setImmediate(() => end('', -1));
      return barrierMode !== 'no-attach-ack';
    };
    if (operation === 'start') {
      const container = containers.get(args.at(-1));
      assert.ok(container);
      const parts = [];
      child.stdin.on('data', chunk => parts.push(chunk));
      child.stdin.once('end', () => {
        if (closed) return;
        if (container.cpu) { verifiedStarts.push(args.at(-1)); return end('RELAY_UPSCALE_VIDEO_OK'); }
        const hash = digest(Buffer.concat(parts));
        producerFixtures.push(hash);
        if (container.barrierNonce) {
          assert.equal(hash, VIDEO_ACCEPTANCE_FIXTURES[0].sha256);
          if (container.allocatorOom) {
            child.stderr.write(`${VIDEO_OOM_MARKER}${container.barrierNonce}\n`);
            container.exitCode = oomMode === 'daemon-mismatch' ? 1 : VIDEO_OOM_EXIT_CODE;
            return end('', VIDEO_OOM_EXIT_CODE);
          }
          const marker = `${VIDEO_BARRIER_MARKER}${container.barrierNonce}\n`;
          const writeMarker = () => {
            child.stderr.write('Tile 1/4\n' + marker.slice(0, 20));
            child.stderr.write(marker.slice(20));
          };
          if (barrierMode === 'missing') return end('', 1);
          if (barrierMode === 'hard-timeout') { child.stderr.write('Tile 1/4\n'); return; }
          if (barrierMode === 'worker-exited') {
            child.emit('exit', 1);
            writeMarker();
            return end('', 1);
          }
          if (barrierMode === 'holds-marker') { emitMarker(writeMarker); return; }
          writeMarker();
          if (barrierMode === 'timeout-early-exit' && producerFixtures.length === 2) {
            setTimeout(() => { child.emit('exit', 1); end('', 1); }, 200);
          }
          return;
        }
        container.badMedia = hash !== VIDEO_ACCEPTANCE_FIXTURES[0].sha256;
        if (!container.badMedia) return end(output);
        child.stderr.write('RuntimeError\n\tTile 1/4\n');
        end('', 1);
      });
    } else {
      setImmediate(() => {
        if (operation === 'create') {
          const name = args[args.indexOf('--name') + 1];
          const cpu = args.includes('NVIDIA_VISIBLE_DEVICES=void');
          if (!cpu) assert.equal(containers.size, 0, 'No new producer before exact absence checks for prior work');
          const container = { cpu };
          if (!cpu && args.includes('-c')) {
            assert.deepEqual(args.slice(-5, -3), [EXPERIMENT_IMAGE, '-c']);
            const worker = digest(args.at(-3));
            assert.ok([VIDEO_BARRIER_WORKER_SHA256, VIDEO_OOM_WORKER_SHA256].includes(worker));
            container.allocatorOom = worker === VIDEO_OOM_WORKER_SHA256;
            assert.equal(args.at(-2), '2');
            assert.match(args.at(-1), /^[0-9a-f]{32}$/);
            for (const arg of ['--mount', '--volume', '--privileged']) assert.ok(!args.includes(arg));
            container.barrierNonce = args.at(-1);
          }
          containers.set(name, container);
          end('a'.repeat(64));
        } else if (operation === 'inspect') end(JSON.stringify({ Running: false, Status: 'exited',
          ExitCode: containers.get(args.at(-1))?.exitCode ?? 0, OOMKilled: false }));
        else if (operation === 'rm') {
          const name = args.at(-1);
          const container = containers.get(name);
          if (!inventoryFailure || !(container?.badMedia || container?.barrierNonce)) containers.delete(name);
          end(name);
        } else if (operation === 'ls') {
          const name = args.find(arg => arg.startsWith('name=^/')).slice(7, -1);
          inventories.push(name);
          end(containers.has(name) ? 'a'.repeat(64) : '');
        } else assert.fail(`Unexpected operation ${operation}`);
      });
    }
    return child;
  };
  const security = {
    normalizeOrigin: candidate => candidate,
    getPairing: candidate => candidate === origin,
    validateBridgeToken: (candidate, token) => candidate === origin && token === bridgeToken,
  };
  const requirePairing = (req, res) => {
    if (security.validateBridgeToken(req.headers.origin, req.headers['x-alorbach-bridge-token'])) return req.headers.origin;
    res.writeHead(403).end('{}');
  };
  const storageBudget = new RenderStorageBudget({ maxTotalBytes: 2 * 1024 ** 3 });
  const uploads = createRenderUploadRoutes({ config: { enabled: true, root: path.join(root, 'uploads'), privateRootConfirmed: true }, security, requirePairing, storageBudget });
  const routes = createUpscaleRoutes({
    config: { enabled: true, dockerExecutable: process.execPath, imageId: EXPERIMENT_IMAGE, timeoutMs,
      operatorVideoTokenHash: digest(acceptanceToken), operatorFaultAcceptance: enabled,
      operatorVideoLifecycleAcceptance: lifecycle, artifactRoot: path.join(root, 'result'), artifactPrivateRootConfirmed: true, spawn },
    jobManager, security, requirePairing, storageBudget, uploads: uploads.blenderUploads,
  });
  storageBudget.initializeWith(() => Promise.all([uploads.initializeStorage(), routes.initializeStorage()]));
  let markImageStarted;
  const imageStarted = new Promise(resolve => { markImageStarted = resolve; });
  const image = faultSession && mockImageCancellation(jobManager, faultSession, markImageStarted);
  let loseAdmission = loseVideoReceipt;
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/v1/status') {
        const jobs = jobManager.snapshot();
        for (const job of jobs.recent) job.session_input = privateQueueDetail;
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ success: true, jobs }));
        return;
      }
      if (image && await image(req, res, url)) return;
      if (loseAdmission && req.method === 'POST' && url.pathname === OPERATOR) {
        const end = res.end;
        res.end = function (...args) {
          if (this.statusCode !== 202) return end.apply(this, args);
          loseAdmission = false;
          return this.destroy();
        };
      }
      if (await uploads.handle(req, res, url) || await routes.handle(req, res, url)) return;
      res.writeHead(404).end('{}');
    } catch (error) { res.destroy(error); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (inventoryFailure) {
      const store = await routes.initializeStorage();
      await assert.rejects(routes.close(), /unconfirmed/);
      // The containers are mocks. Keep the quarantine markers but release the
      // fixture's open Windows handle before removing its temporary root.
      await store.lock.close();
    } else await routes.close();
    await uploads.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const config = { port: server.address().port, origin, bridgeToken, acceptanceToken };
  return { config, jobManager, routes, containers, producerFixtures, inventories, verifiedStarts, imageStarted, markerReady };
}

test('protected fault session correlates cancellation and every video case with the actual shared queue', async t => {
  const h = await harness(t, { faultSession: 'complete' });
  const { session, image, video } = await runFailureSession({ ...h.config, sessionId: '0123456789abcdef'.repeat(2), trayPid: 21, serverPid: 22 });
  assert.equal(session.state, 'passed', JSON.stringify({ session, image, video }));
  assert.equal(session.safe_to_stop, true);
  assert.equal(session.serving_evidence, false);
  assert.equal(image.running_phase, CANCELLATION_PAUSED_PHASE);
  assert.equal(image.attach_cli_signal_request_accepted, true);
  assert.equal(image.terminal_status, 'cancelled');
  assert.equal(image.owner_artifact_status, 404);
  assert.deepEqual(session.image_queue, { request_id: image.request_id, queue_request_id: image.request_id,
    queue_job_id: image.local_job_id, terminal_status: 'cancelled' });
  assert.equal(video.cases.length, 6);
  assert.deepEqual(video.cases.map(item => item.upload_absence_status), [404, 404, 404, 404, 404, 404]);
  assert.deepEqual(video.cases.map(item => item.server_content_verified), [true, false, false, false, undefined, true]);
  assert.deepEqual(video.cases.map(item => item.artifact_count), [1, 0, 0, 0, undefined, 1]);
  for (const [index, item] of video.cases.entries()) {
    const check = session.video_checks[index];
    if (item.admission_status === 413) assert.equal(check.no_queue_admission_observed, true);
    else {
      assert.equal(check.job_id, item.job_id);
      assert.equal(check.queue_request_id, item.job_id);
      assert.equal(item.wrong_pairing_artifact_status, 403);
      assert.equal(item.wrong_operator_artifact_status, 404);
      assert.equal(item.public_artifact_status, 404);
    }
  }
  const evidence = JSON.stringify({ session, image, video });
  for (const privateValue of [bridgeToken, acceptanceToken, origin, privateQueueDetail]) assert.equal(evidence.includes(privateValue), false);
  assert.equal(h.containers.size, 0);
});

for (const options of [{ faultSession: 'lose-completion' }, { faultSession: 'complete', loseVideoReceipt: true }]) {
  test(`protected fault session remains unsafe on missing ${options.loseVideoReceipt ? 'video admission' : 'image completion'}`, async t => {
    const h = await harness(t, options);
    const { session, image, video } = await runFailureSession({ ...h.config, sessionId: '0123456789abcdef'.repeat(2), trayPid: 21, serverPid: 22 });
    assert.equal(session.state, 'incomplete');
    assert.equal(session.safe_to_stop, false);
    if (options.loseVideoReceipt) {
      assert.equal(image.termination_confirmed, true);
      assert.equal(video.cases.length, 1);
      assert.equal(video.cases[0].admission_uncertain, true);
      assert.equal(video.cases[0].upload_delete_status, undefined);
    } else {
      assert.equal(image.termination_confirmed, false);
      assert.equal(video.cases.length, 0);
    }
  });
}

test('a proved cancelled image can be safe to stop without claiming a passing CUDA abort', async t => {
  const h = await harness(t, { faultSession: 'no-attach-ack' });
  const { session, image, video } = await runFailureSession({ ...h.config, sessionId: '0123456789abcdef'.repeat(2), trayPid: 21, serverPid: 22 });
  assert.equal(session.state, 'incomplete');
  assert.equal(session.safe_to_stop, true);
  assert.equal(image.termination_confirmed, true);
  assert.equal(image.owner_artifact_status, 404);
  assert.equal(image.attach_cli_signal_request_accepted, undefined);
  assert.equal(video.cases.length, 0);
});

test('a lost initial image reply triggers owner-scoped cancellation and retains the uncertain fence', async t => {
  const h = await harness(t, { faultSession: 'lose-admission' });
  const { session, image, video } = await runFailureSession({ ...h.config, sessionId: '0123456789abcdef'.repeat(2), trayPid: 21, serverPid: 22 });
  assert.equal(image.admission_attempted, true);
  assert.equal(image.cleanup_cancel_status, 200);
  assert.equal(image.termination_confirmed, false);
  const [job] = h.jobManager.snapshot().recent;
  assert.equal(job.request_id, image.request_id);
  assert.equal(job.status, 'cancelled');
  assert.equal(h.jobManager.running.size, 0);
  assert.equal(session.safe_to_stop, false);
  assert.equal(session.state, 'incomplete');
  assert.equal(video.cases.length, 0);
});

test('a cancelled image with an unexpected artifact cannot authorize a stop', async t => {
  const h = await harness(t, { faultSession: 'unexpected-artifact' });
  const { session, image, video } = await runFailureSession({ ...h.config, sessionId: '0123456789abcdef'.repeat(2), trayPid: 21, serverPid: 22 });
  assert.equal(session.state, 'incomplete');
  assert.equal(session.safe_to_stop, false);
  assert.equal(image.termination_confirmed, true);
  assert.equal(image.owner_artifact_status, 200);
  assert.equal(video.cases.length, 0);
});

test('a disconnected Build45 parent leaves only non-authorizing, hash-bound evidence and admits no video', { timeout: 10000 }, async t => {
  const h = await harness(t, { faultSession: 'wait-for-parent-abort' });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'build45-fault-session-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const child = spawnClient(process.execPath, [require.resolve('../scripts/build45-upscale-failure-acceptance'), directory],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const output = [];
  child.stdout.on('data', chunk => output.push(chunk));
  child.stderr.on('data', chunk => output.push(chunk));
  const closed = once(child, 'close');
  child.stdin.write(JSON.stringify({ ...h.config, sessionId: '0123456789abcdef'.repeat(2), trayPid: 21, serverPid: 22 }) + '\n');
  await Promise.race([h.imageStarted, closed.then(() => { throw new Error('Child exited before admission mock.'); })]);
  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
  assert.equal(output.length, 0);
  const files = await fs.readdir(directory);
  assert.deepEqual(files.sort(), ['image-cancellation-report.json', 'session-result.pending.json', 'video-fault-report.json']);
  const raw = await Promise.all(files.map(file => fs.readFile(path.join(directory, file), 'utf8')));
  const session = JSON.parse(raw[1]);
  assert.equal(session.safe_to_stop, false);
  assert.equal(session.state, 'incomplete');
  assert.equal(session.image_report_sha256, digest(raw[0]));
  assert.equal(session.video_report_sha256, digest(raw[2]));
  const image = JSON.parse(raw[0]);
  assert.equal(image.terminal_status, 'cancelled');
  assert.equal(image.state, 'incomplete');
  assert.deepEqual(JSON.parse(raw[2]).cases, []);
  for (const privateValue of [bridgeToken, acceptanceToken, origin, privateQueueDetail]) assert.equal(raw.join('').includes(privateValue), false);
});

test('operator fault plan exercises the shared route, fixed cases and exact-name cleanup', async t => {
  const h = await harness(t);
  const report = await runFaultAcceptance(h.config);
  assert.equal(report.state, 'fixture_rejections_passed', JSON.stringify(report));
  assert.equal(report.serving_evidence, false);
  assert.deepEqual(report.blocked_cases, { 'cancel-running': 'cuda_synchronized_marker_unavailable', 'timeout-running': 'cuda_synchronized_marker_unavailable' });
  assert.equal(report.cases.length, 6);
  const cases = Object.fromEntries(report.cases.map(record => [record.case, record]));
  assert.equal(cases['truncated'].terminal_code, 'upscale_artifact_invalid');
  assert.equal(cases['truncated'].completed_tile_observed, undefined);
  assert.equal(cases['oversize-bytes'].input_size_bytes, MAX_INPUT_BYTES + 1);
  assert.equal(cases['oversize-bytes'].admission_status, 413);
  assert.equal(cases['oversize-bytes'].job_id, undefined);
  assert.equal(h.producerFixtures.length, 5);
  assert.equal(h.inventories.filter(name => !name.startsWith('relay-upscale-verify-')).length, 5);
  assert.equal(h.containers.size, 0);
  assert.equal(h.jobManager.running.size, 0);
  assert.equal(h.routes.availability().operational, false);
  assert.equal(h.routes.availability().real_container_validated, false);
});

test('fault cases require explicit enablement, operator credentials, fixed scale and compiled uploads', async t => {
  const disabled = await harness(t, { enabled: false });
  const report = await runFaultAcceptance(disabled.config);
  assert.equal(report.failure, 'operator_fault_acceptance_unavailable');
  assert.equal(report.cases.length, 0);
  const disabledCall = client(disabled.config);
  const payload = { upload_id: randomUUID(), source_mime_type: 'video/x-matroska', scale: 2 };
  assert.equal((await disabledCall('POST', OPERATOR, { request_id: 'disabled', acceptance_case: 'truncated', payload })).body.code, 'upscale_acceptance_case_invalid');

  const enabled = await harness(t);
  const call = client(enabled.config);
  assert.equal((await call('GET', OPERATOR, undefined, { 'x-relay-video-acceptance-token': '0'.repeat(64) })).status, 404);
  assert.equal((await call('POST', PUBLIC, { request_id: 'public', acceptance_case: 'truncated', payload })).status, 400);
  assert.equal((await call('POST', OPERATOR, { request_id: 'invalid', acceptance_case: 'constructor', payload })).body.code, 'upscale_acceptance_case_invalid');
  assert.equal((await call('POST', OPERATOR, { request_id: 'wrong-scale', acceptance_case: 'truncated', payload: { ...payload, scale: 4 } })).body.code, 'upscale_acceptance_case_invalid');
  assert.equal((await call('POST', OPERATOR, { request_id: 'unowned', acceptance_case: 'truncated', payload })).body.code, 'upscale_upload_not_found');
  const wrongBytes = Buffer.alloc(VIDEO_FAULT_CASES.truncated.fixture.sizeBytes);
  const sha256 = digest(wrongBytes);
  const upload = (await call('POST', '/v1/relay/render/uploads', { total_bytes: wrongBytes.length, chunk_bytes: wrongBytes.length, sha256 })).body.upload;
  const source = `/v1/relay/render/uploads/${upload.id}`;
  assert.equal((await call('PUT', `${source}/chunks/0`, wrongBytes, { 'Content-Type': 'application/octet-stream', 'X-Upload-SHA256': sha256 })).status, 200);
  assert.equal((await call('POST', `${source}/complete`)).status, 200);
  assert.equal((await call('POST', OPERATOR, { request_id: 'wrong-content', acceptance_case: 'truncated', payload: { ...payload, upload_id: upload.id } })).body.code, 'upscale_acceptance_fixture_invalid');
  assert.equal(enabled.producerFixtures.length, 0);
});

test('running cancellation and timeout acceptance remain disabled without the lifecycle opt-in', async t => {
  const h = await harness(t);
  const call = client(h.config);
  assert.equal(upscaleConfigFromEnv({}).operatorVideoLifecycleAcceptance, false);
  assert.equal(upscaleConfigFromEnv({ [OPERATOR_VIDEO_BARRIER_ENV]: '1' }).operatorVideoLifecycleAcceptance, true);
  assert.equal((await runVideoLifecycleAcceptance(h.config)).failure, 'operator_lifecycle_acceptance_unavailable');
  for (const acceptance_case of ['cancel-running', 'timeout-running', VIDEO_OOM_CASE]) {
    const response = await call('POST', OPERATOR, { request_id: `blocked-${acceptance_case}`, acceptance_case,
      payload: { upload_id: randomUUID(), source_mime_type: 'video/x-matroska', scale: 2 } });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, 'upscale_acceptance_case_invalid');
  }
  assert.equal(h.producerFixtures.length, 0);
});

test('lifecycle suite confirms post-forward stop, process and queue cleanup, and a healthy recovery job', { timeout: 15000 }, async t => {
  const h = await harness(t, { lifecycle: true });
  const report = await runVideoLifecycleAcceptance(h.config);
  assert.equal(report.state, 'passed', JSON.stringify(report));
  assert.equal(report.safe_to_stop, true);
  assert.equal(report.serving_evidence, false);
  assert.equal(report.worker_sha256, VIDEO_BARRIER_WORKER_SHA256);
  assert.deepEqual(report.cases.map(item => item.case), ['cancel-running', 'timeout-running', 'after-lifecycle']);
  const [cancelled, timedOut, recovered] = report.cases;
  assert.equal(cancelled.owner_cancel_status, 200);
  assert.equal(cancelled.terminal_status, 'cancelled');
  assert.equal(cancelled.stop_at_cuda_forward_barrier, 'cancelled');
  assert.equal(timedOut.owner_cancel_status, undefined);
  assert.equal(timedOut.terminal_status, 'failed');
  assert.equal(timedOut.terminal_code, 'upscale_timeout');
  assert.equal(timedOut.stop_at_cuda_forward_barrier, 'barrier_timeout');
  assert.equal(recovered.terminal_status, 'completed');
  for (const stopped of [cancelled, timedOut]) {
    assert.equal(stopped.inference_phase, VIDEO_BARRIER_PAUSED);
    assert.equal(stopped.cuda_forward_barrier_observed, true);
    assert.equal(stopped.producer_cleanup_confirmed, true);
    assert.equal(stopped.verifier_cleanup_confirmed, null);
    assert.equal(stopped.storage_cleanup_confirmed, true);
    assert.equal(stopped.artifact_status, 404);
    assert.equal(stopped.public_artifact_status, 404);
  }
  assert.equal(h.verifiedStarts.length, 1, 'Only the recovery case may start the verifier');
  assert.equal(h.inventories.length, 4);
  assert.equal(h.containers.size, 0);
  assert.equal(h.jobManager.running.size, 0);
  const modelIds = new Set(report.cases.map(item => item.queue_job_id));
  assert.equal(modelIds.size, 3);
  for (const item of report.cases) {
    assert.ok(Number.isSafeInteger(item.queue_job_id));
    assert.equal(item.queue_request_id, item.job_id);
    assert.equal(item.upload_absence_status, 404);
  }
  assert.equal(h.routes.availability().operational, false);
  assert.equal(h.routes.availability().image_validation_evidence_matches, false);
  for (const secret of [bridgeToken, acceptanceToken, origin, privateQueueDetail]) assert.ok(!JSON.stringify(report).includes(secret));
});

for (const barrierMode of ['missing', 'worker-exited', 'no-attach-ack']) {
  test(`lifecycle acceptance fails closed when the barrier is ${barrierMode}`, async t => {
    const h = await harness(t, { lifecycle: true, barrierMode });
    const report = await runVideoLifecycleAcceptance(h.config);
    assert.equal(report.state, 'incomplete');
    assert.equal(report.safe_to_stop, true);
    assert.equal(report.cases.length, 1);
    assert.equal(report.cases[0].failure, barrierMode === 'no-attach-ack' ? 'cuda_forward_stop_unverified' : 'cuda_forward_barrier_unverified');
    assert.equal(report.cases[0].cuda_forward_barrier_observed, barrierMode === 'no-attach-ack');
    assert.equal(report.cases[0].stop_at_cuda_forward_barrier, null);
    assert.equal(report.cases[0].artifact_status, 404);
    assert.equal(report.cases[0].upload_absence_status, 404);
    assert.equal(h.containers.size, 0);
    assert.equal(h.verifiedStarts.length, 0);
  });
}

test('worker hard deadline cleans up a hanging producer without treating tile logs as a CUDA barrier', async t => {
  const h = await harness(t, { lifecycle: true, barrierMode: 'hard-timeout', timeoutMs: 400 });
  const report = await runVideoLifecycleAcceptance(h.config);
  assert.equal(report.state, 'incomplete');
  assert.equal(report.safe_to_stop, true);
  assert.equal(report.cases.length, 1);
  const [attempted] = report.cases;
  assert.equal(attempted.failure, 'cuda_forward_barrier_unverified');
  assert.equal(attempted.cuda_forward_barrier_observed, false);
  assert.equal(attempted.stop_at_cuda_forward_barrier, null);
  assert.equal(attempted.terminal_status, 'failed');
  assert.equal(attempted.termination_confirmed, true);
  assert.equal(attempted.upload_absence_status, 404);
  assert.equal(h.containers.size, 0);
});

test('a producer exit after the marker does not qualify as a barrier timeout', async t => {
  const h = await harness(t, { lifecycle: true, barrierMode: 'timeout-early-exit' });
  const report = await runVideoLifecycleAcceptance(h.config);
  assert.equal(report.state, 'incomplete');
  assert.equal(report.safe_to_stop, true);
  assert.equal(report.cases.length, 2);
  assert.equal(report.cases[0].state, 'passed');
  const timeout = report.cases[1];
  assert.equal(timeout.cuda_forward_barrier_observed, true);
  assert.equal(timeout.stop_at_cuda_forward_barrier, null);
  assert.equal(timeout.terminal_code, 'upscale_acceptance_barrier_unverified');
  assert.equal(timeout.termination_confirmed, true);
  assert.equal(h.containers.size, 0);
});

test('lifecycle acceptance keeps the lane and original upload when Docker removal is unconfirmed', async t => {
  const h = await harness(t, { lifecycle: true, inventoryFailure: true });
  const report = await runVideoLifecycleAcceptance(h.config);
  assert.equal(report.state, 'incomplete');
  assert.equal(report.safe_to_stop, false);
  assert.equal(report.cases.length, 1);
  const [attempted] = report.cases;
  assert.equal(attempted.cuda_forward_barrier_observed, true);
  assert.equal(attempted.stop_at_cuda_forward_barrier, null);
  assert.equal(attempted.terminal_status, 'quarantined');
  assert.equal(attempted.upload_delete_status, undefined);
  assert.equal(h.containers.size, 1);
  assert.equal(h.jobManager.running.size, 1);
  assert.equal(h.verifiedStarts.length, 0);
});

async function readyBarrierRequest(call, acceptanceCase) {
  const fixture = VIDEO_ACCEPTANCE_FIXTURES[0];
  const bytes = await fs.readFile(path.join(__dirname, 'fixtures/upscale-video/no-audio.mkv'));
  const upload = (await call('POST', '/v1/relay/render/uploads', { total_bytes: bytes.length, chunk_bytes: bytes.length, sha256: fixture.sha256 })).body.upload;
  const source = `/v1/relay/render/uploads/${upload.id}`;
  assert.equal((await call('PUT', `${source}/chunks/0`, bytes, { 'Content-Type': 'application/octet-stream', 'X-Upload-SHA256': fixture.sha256 })).status, 200);
  assert.equal((await call('POST', `${source}/complete`)).status, 200);
  return { request_id: 'marker-gating', acceptance_case: acceptanceCase,
    payload: { upload_id: upload.id, source_mime_type: 'video/x-matroska', scale: 2 } };
}

test('planned cancellation requires owner, fixed fixture and a currently held CUDA barrier', { timeout: 10000 }, async t => {
  const h = await harness(t, { lifecycle: true, barrierMode: 'holds-marker' });
  const call = client(h.config);
  const request = await readyBarrierRequest(call, 'cancel-running');
  assert.equal((await call('POST', PUBLIC, request)).status, 400);
  assert.equal((await call('POST', OPERATOR, { ...request, payload: { ...request.payload, scale: 4 } })).status, 400);
  const submitted = await call('POST', OPERATOR, request);
  assert.equal(submitted.status, 202);
  const { cancel_url: cancelUrl, status_url: jobUrl } = submitted.body.job;
  const emit = await h.markerReady;
  assert.equal((await call('POST', cancelUrl)).status, 409);
  assert.equal((await call('DELETE', jobUrl)).status, 409);
  assert.equal((await call('GET', jobUrl)).body.job.inference_phase, undefined);
  emit();
  assert.equal((await call('GET', jobUrl)).body.job.inference_phase, VIDEO_BARRIER_PAUSED);
  assert.equal((await call('POST', cancelUrl, undefined, { 'X-Alorbach-Bridge-Token': randomUUID() })).status, 403);
  assert.equal((await call('POST', cancelUrl, undefined, { 'x-relay-video-acceptance-token': randomUUID() })).status, 404);
  assert.equal((await call('DELETE', jobUrl)).body.cancel_requested, true);
  assert.equal((await call('POST', cancelUrl)).status, 409);
});

test('neither operator cancellation route can stop a timeout case at its CUDA barrier', { timeout: 10000 }, async t => {
  const h = await harness(t, { lifecycle: true, barrierMode: 'holds-marker' });
  const call = client(h.config);
  const request = await readyBarrierRequest(call, 'timeout-running');
  const submitted = await call('POST', OPERATOR, request);
  assert.equal(submitted.status, 202);
  const { cancel_url: cancelUrl, status_url: jobUrl } = submitted.body.job;
  const emit = await h.markerReady;
  assert.equal((await call('POST', cancelUrl)).status, 409);
  assert.equal((await call('DELETE', jobUrl)).status, 409);
  emit();
  assert.equal((await call('GET', jobUrl)).body.job.inference_phase, VIDEO_BARRIER_PAUSED);
  assert.equal((await call('POST', cancelUrl)).status, 409);
  assert.equal((await call('DELETE', jobUrl)).status, 409);
  assert.equal((await call('GET', jobUrl)).body.job.inference_phase, VIDEO_BARRIER_PAUSED);
});

test('interrupted lifecycle cleanup waits for the cancel barrier before requesting deletion', { timeout: 10000 }, async t => {
  const h = await harness(t, { lifecycle: true, barrierMode: 'holds-marker' });
  const controller = new AbortController();
  const pending = runVideoLifecycleAcceptance(h.config, controller.signal);
  const emit = await h.markerReady;
  controller.abort();
  emit();
  const report = await pending;
  assert.equal(report.state, 'incomplete');
  assert.equal(report.safe_to_stop, false);
  assert.equal(report.cases.length, 1);
  const [attempted] = report.cases;
  assert.equal(attempted.failure, 'interrupted');
  assert.equal(attempted.cleanup_cancel_status, 200);
  assert.equal(attempted.termination_confirmed, true);
  assert.equal(attempted.upload_absence_status, 404);
  assert.equal(h.containers.size, 0);
});

test('worker marker observer requires a dedicated, complete nonce-bound line', () => {
  const nonce = '1'.repeat(32);
  const marker = VIDEO_BARRIER_MARKER + nonce;
  let observed = 0;
  const consume = observeVideoMarker(VIDEO_BARRIER_MARKER, nonce, () => observed++);
  for (const chunk of ['\tTile 1/4\n', 'x'.repeat(300) + marker + '\n', marker + 'x\n',
    VIDEO_BARRIER_MARKER + '2'.repeat(32) + '\n', marker.slice(0, 5), marker.slice(5) + '\r']) {
    consume(Buffer.from(chunk));
    assert.equal(observed, 0);
  }
  consume(Buffer.from('\n' + marker + '\n'));
  assert.equal(observed, 1);
});

test('allocator OOM acceptance requires the nonce-bound marker and matching Docker exit before admitting a control', async t => {
  for (const oomMode of ['confirmed', 'daemon-mismatch']) {
    await t.test(oomMode, async subtest => {
      const h = await harness(subtest, { lifecycle: true, oomMode });
      const report = await runVideoLifecycleAcceptance(h.config, undefined, { allocatorOom: true });
      const proved = oomMode === 'confirmed';
      assert.equal(report.state, proved ? 'passed' : 'incomplete', JSON.stringify(report));
      assert.equal(report.safe_to_stop, true);
      assert.equal(report.serving_evidence, false);
      assert.equal(report.worker_sha256, VIDEO_OOM_WORKER_SHA256);
      assert.equal(report.cases.length, proved ? 2 : 1);
      const [oom, control] = report.cases;
      assert.equal(oom.terminal_code, proved ? 'upscale_cuda_allocator_oom' : 'upscale_acceptance_oom_unverified');
      assert.equal(oom.terminal_status, 'failed');
      assert.equal(oom.artifact_status, 404);
      assert.equal(oom.upload_absence_status, 404);
      assert.equal(oom.producer_cleanup_confirmed, true);
      assert.equal(oom.storage_cleanup_confirmed, true);
      assert.equal(oom.verifier_cleanup_confirmed, null);
      if (proved) assert.equal(control.terminal_status, 'completed');
      assert.equal(h.verifiedStarts.length, proved ? 1 : 0);
      assert.equal(h.containers.size, 0);
      assert.equal(h.routes.availability().operational, false);
    });
  }
});

test('unconfirmed inventory retains the lane and source and aborts the remaining plan', async t => {
  const h = await harness(t, { inventoryFailure: true });
  const report = await runFaultAcceptance(h.config);
  assert.equal(report.state, 'incomplete');
  const result = report.cases.at(-1);
  assert.equal(result.terminal_status, 'quarantined');
  assert.equal(result.termination_confirmed, false);
  assert.equal(result.safe_to_stop, false);
  assert.equal(result.artifact_status, 404);
  assert.equal(result.upload_delete_status, undefined);
  assert.equal(h.jobManager.running.size, 1);
  const call = client(h.config);
  assert.equal((await call('DELETE', `/v1/relay/render/uploads/${result.upload_id}`)).status, 409);
  assert.equal(h.producerFixtures.length, 2);
});

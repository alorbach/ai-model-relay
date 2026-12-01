'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { createUpscaleRoutes, UPSCALE_PREFIX: PUBLIC } = require('../src/upscale-coordinator-routes');
const { EXPERIMENT_IMAGE, MAX_INPUT_BYTES } = require('../src/upscale-video-sandbox');
const { OPERATOR_VIDEO_PREFIX: OPERATOR, VIDEO_FAULT_CASES, VIDEO_ACCEPTANCE_FIXTURES } = require('../src/upscale-video-operator-acceptance');
const { createRenderUploadRoutes } = require('../src/render-upload-routes');
const { RenderStorageBudget } = require('../src/render-storage-budget');
const { JobManager } = require('../src/job-manager');
const { client } = require('../scripts/upscale-video-http-acceptance');
const { runFaultAcceptance } = require('../scripts/upscale-video-fault-acceptance');

const origin = 'https://paired.test';
const bridgeToken = 'paired-test-bridge-token';
const acceptanceToken = randomBytes(32).toString('hex');
const digest = value => createHash('sha256').update(value).digest('hex');
const output = Buffer.from('1a45dfa3' + '99'.repeat(150), 'hex');

async function harness(t, { enabled = true, inventoryFailure = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'upscale-fault-'));
  const jobManager = new JobManager();
  const containers = new Map(), producerFixtures = [], inventories = [];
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
      return true;
    };
    if (operation === 'start') {
      const container = containers.get(args.at(-1));
      assert.ok(container);
      const parts = [];
      child.stdin.on('data', chunk => parts.push(chunk));
      child.stdin.once('end', () => {
        if (closed) return;
        if (container.cpu) return end('RELAY_UPSCALE_VIDEO_OK');
        const hash = digest(Buffer.concat(parts));
        producerFixtures.push(hash);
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
          containers.set(name, { cpu });
          end('a'.repeat(64));
        } else if (operation === 'inspect') end(JSON.stringify({ Running: false, Status: 'exited', ExitCode: 0, OOMKilled: false }));
        else if (operation === 'rm') {
          const name = args.at(-1);
          if (!inventoryFailure || !containers.get(name)?.badMedia) containers.delete(name);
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
    config: { enabled: true, dockerExecutable: process.execPath, imageId: EXPERIMENT_IMAGE, timeoutMs: 2000,
      operatorVideoTokenHash: digest(acceptanceToken), operatorFaultAcceptance: enabled,
      artifactRoot: path.join(root, 'result'), artifactPrivateRootConfirmed: true, spawn },
    jobManager, security, requirePairing, storageBudget, uploads: uploads.blenderUploads,
  });
  storageBudget.initializeWith(() => Promise.all([uploads.initializeStorage(), routes.initializeStorage()]));
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (await uploads.handle(req, res, url) || await routes.handle(req, res, url)) return;
      res.writeHead(404).end('{}');
    } catch (error) { res.destroy(error); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (inventoryFailure) await assert.rejects(routes.close(), /unconfirmed/);
    else await routes.close();
    await uploads.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const config = { port: server.address().port, origin, bridgeToken, acceptanceToken };
  return { config, jobManager, routes, containers, producerFixtures, inventories };
}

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

test('running cancellation and timeout acceptance stay blocked for the current image', async t => {
  const h = await harness(t);
  const call = client(h.config);
  for (const acceptance_case of ['cancel-running', 'timeout-running']) {
    const response = await call('POST', OPERATOR, { request_id: `blocked-${acceptance_case}`, acceptance_case,
      payload: { upload_id: randomUUID(), source_mime_type: 'video/x-matroska', scale: 4 } });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, 'upscale_acceptance_case_invalid');
  }
  assert.equal(h.producerFixtures.length, 0);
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

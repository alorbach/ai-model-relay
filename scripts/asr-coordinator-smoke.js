'use strict';
// Explicit isolated operator experiment. No running relay imports or settings.
const assert = require('assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { spawn } = require('child_process');
const { pcm, wav, cleanupSmoke, withSmokeRoot, removeSmokeRoot, assertReportSeparate } = require('./asr-coordinator-smoke-lifecycle');
const [dockerExecutable, imageId, fixturePath, reportPath] = process.argv.slice(2);
assert.ok(path.isAbsolute(dockerExecutable || ''), 'Absolute Docker executable required');
assert.match(imageId || '', /^sha256:[a-f0-9]{64}$/);
assert.ok(path.isAbsolute(fixturePath || ''), 'Absolute fixture WAV path required');
assert.ok(path.isAbsolute(reportPath || ''), 'Absolute report path required');
const initialReport = { success: false, timestamp: new Date().toISOString(), image_id: imageId,
  running_relay_modified: false, user_state_accessed: false, host_asr_invoked: false, isolated_state: true };
async function main(context) {
  const root = context.root;
  const samples = pcm(fs.readFileSync(fixturePath)), fixture = wav(samples);
  const isolatedState = path.join(root, 'state');
  fs.mkdirSync(isolatedState); fs.writeFileSync(path.join(isolatedState, 'state.json'), '{}');
  process.env.AI_MODEL_RELAY_STATE_DIR = isolatedState;
  const { createAsrRoutes, ASR_PREFIX: prefix } = require('../src/asr-coordinator-routes');
  const { createAsrSandbox } = require('../src/asr-sandbox');
  const { createRenderUploadRoutes } = require('../src/render-upload-routes');
  const { RenderStorageBudget } = require('../src/render-storage-budget');
  const { JobManager } = require('../src/job-manager');
  const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const host = process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
  const names = [], children = [], closures = [], closedChildren = new WeakSet();
  function trackedSpawn(exe, args, options) {
    if (args[2] === 'container' && args[3] === 'create') names.push(args[args.indexOf('--name') + 1]);
    const child = spawn(exe, args, options); children.push(child);
    closures.push(new Promise(resolve => { child.once('close', () => { closedChildren.add(child); resolve(); }); }));
    return child;
  }
  function cli(args) {
    return new Promise((resolve, reject) => {
      const child = trackedSpawn(dockerExecutable, ['--host', host, ...args], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const chunks = []; let bytes = 0;
      const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
      child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > 1024 ** 2) child.kill('SIGKILL'); else chunks.push(chunk); });
      child.stderr.on('data', () => {});
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', code => { clearTimeout(timer); if (code === 0 && bytes <= 1024 ** 2) resolve(Buffer.concat(chunks).toString().trim()); else reject(new Error('Docker evidence operation failed')); });
    });
  }
  const report = context.report;
  Object.assign(report, { fixture_sha256: sha(fixture), fixture_duration_seconds: samples.length / 32000 });
  let checksPassed = false;
  const origin = 'https://asr-smoke.invalid', token = crypto.randomBytes(32).toString('hex'), other = crypto.randomBytes(32).toString('hex');
  const security = { normalizeOrigin: value => value, getPairing: value => value === origin,
    validateBridgeToken: (value, secret) => value === origin && [token, other].includes(secret) };
  const requirePairing = (req, res) => { if (security.validateBridgeToken(req.headers.origin, req.headers['x-alorbach-bridge-token'])) return origin; res.writeHead(403); res.end('{}'); return null; };
  let maximum = 64 * 1024 ** 2;
  const storageBudget = new RenderStorageBudget({ getMaxTotalBytes: () => maximum });
  const uploads = createRenderUploadRoutes({ config: { enabled: true, root: path.join(root, 'uploads'), privateRootConfirmed: true }, security, requirePairing, storageBudget });
  const jobManager = new JobManager();
  const config = { enabled: true, dockerExecutable, imageId, timeoutMs: 120000, artifactRoot: path.join(root, 'artifacts'), artifactPrivateRootConfirmed: true,
    validationEvidence: { image_id: imageId, cuda_asr_verified: true, word_timestamps_verified: true, cancellation_removal_verified: true } };
  const sandbox = createAsrSandbox({ ...config, spawn: trackedSpawn });
  const routes = createAsrRoutes({ config, jobManager, security, requirePairing, uploads: uploads.blenderUploads, storageBudget, sandbox });
  storageBudget.initializeWith(() => Promise.all([uploads.initializeStorage(), routes.initializeStorage()]));
  const server = http.createServer(async (req, res) => {
    try { const url = new URL(req.url, 'http://localhost'); if (await uploads.handle(req, res, url)) return; if (await routes.handle(req, res, url)) return; res.writeHead(404); res.end('{}'); }
    catch { res.destroy(); }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  function call(target, body, method = 'POST', secret = token, headers = {}) {
    const bytes = Buffer.isBuffer(body) ? body : body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    const result = new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: target, method, headers: {
        Origin: origin, 'X-Alorbach-Bridge-Token': secret, 'Content-Type': 'application/json', 'Content-Length': bytes.length, ...headers } }, res => {
        const parts = []; res.on('data', chunk => parts.push(chunk)); res.on('error', reject);
        res.on('end', () => { const data = Buffer.concat(parts); try { resolve({ status: res.statusCode, bytes: data,
          body: res.headers['content-type']?.startsWith('application/json') ? JSON.parse(data.toString() || '{}') : data.toString() }); } catch (error) { reject(error); } });
      }); req.setTimeout(150000, () => req.destroy(new Error('HTTP smoke request timeout'))); req.on('error', reject); req.end(bytes);
    }); result.catch(() => {}); return result;
  }
  async function upload(bytes) {
    const created = await call('/v1/relay/render/uploads', { total_bytes: bytes.length, chunk_bytes: Math.min(bytes.length, 1024 ** 2), sha256: sha(bytes) });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const url = '/v1/relay/render/uploads/' + created.body.upload.id;
    for (let index = 0, offset = 0; offset < bytes.length; index++, offset += 1024 ** 2) {
      const chunk = bytes.subarray(offset, offset + 1024 ** 2);
      assert.equal((await call(url + '/chunks/' + index, chunk, 'PUT', token, { 'Content-Type': 'application/octet-stream', 'X-Upload-SHA256': sha(chunk) })).status, 200);
    }
    assert.equal((await call(url + '/complete')).status, 200);
    return { id: created.body.upload.id, url };
  }
  async function terminal(url) {
    const deadline = Date.now() + 150000;
    while (Date.now() < deadline) {
      const response = await call(url, undefined, 'GET'); assert.equal(response.status, 200);
      if (['completed', 'failed', 'cancelled', 'quarantined'].includes(response.body.job.status)) return response.body.job;
      await delay(100);
    }
    throw new Error('HTTP job deadline exceeded');
  }
  context.cleanupManaged = true;
  try {
    const source = await upload(fixture);
    const payload = { upload_id: source.id, source_mime_type: 'audio/wav', language: 'en' };
    const body = { request_id: 'inference', payload };
    assert.equal((await call(prefix, body, 'POST', 'invalid')).status, 403);
    assert.equal((await call(prefix, body, 'POST', other)).status, 404);
    const started = Date.now(), accepted = await call(prefix, body); assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
    assert.equal((await call(prefix, body)).body.job.id, accepted.body.job.id);
    assert.equal((await call(prefix, { ...body, payload: { ...payload, language: 'de' } })).status, 409);
    assert.equal((await call(accepted.body.job.status_url, undefined, 'GET', other)).status, 404);
    const completed = await terminal(accepted.body.job.status_url);
    assert.equal(completed.status, 'completed', JSON.stringify(completed)); assert.equal(completed.termination_confirmed, true); assert.equal(completed.artifacts.length, 2);
    const json = await call(completed.artifacts.find(item => item.index === 'json').url, undefined, 'GET');
    const srt = await call(completed.artifacts.find(item => item.index === 'srt').url, undefined, 'GET');
    assert.equal(json.status, 200); assert.equal(srt.status, 200); assert.ok(json.body.words.length); assert.ok(json.body.segments.length); assert.equal(json.body.srt, srt.body);
    for (const [index, downloaded] of [['json', json], ['srt', srt]]) {
      const artifact = completed.artifacts.find(item => item.index === index);
      assert.equal(sha(downloaded.bytes), artifact.sha256); assert.equal(downloaded.bytes.length, artifact.size_bytes);
      assert.equal((await call(artifact.url, undefined, 'GET', other)).status, 404);
    }
    report.inference = { elapsed_ms: Date.now() - started, word_count: json.body.words.length, segment_count: json.body.segments.length,
      normalized_reference_match: json.body.text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() === 'this is a short test speech is recognized safely inside a sandbox',
      artifacts: completed.artifacts.map(({ index, size_bytes, sha256 }) => ({ index, size_bytes, sha256 })) };
    report.auth_owner_idempotency = true;
    report.shared_budget_before_quota = storageBudget.snapshot();
    const beforeNames = names.length;
    maximum = storageBudget.total() + 1;
    const quotaAccepted = await call(prefix, { request_id: 'quota', payload }); assert.equal(quotaAccepted.status, 202);
    const quota = await terminal(quotaAccepted.body.job.status_url);
    assert.equal(quota.status, 'failed'); assert.equal(quota.code, 'asr_artifact_quota'); assert.equal(names.length, beforeNames);
    maximum = 64 * 1024 ** 2;
    report.shared_budget_rejection_before_container_create = true;

    const repeated = Buffer.alloc(32000 * 480);
    for (let offset = 0; offset < repeated.length; offset += samples.length) samples.copy(repeated, offset);
    const longSource = await upload(wav(repeated));
    const cancelAccepted = await call(prefix, { request_id: 'cancel', payload: { ...payload, upload_id: longSource.id } }); assert.equal(cancelAccepted.status, 202);
    const deadline = Date.now() + 30000;
    while (names.length === beforeNames && Date.now() < deadline) await delay(100);
    assert.equal(names.length, beforeNames + 1);
    const cancelName = names.at(-1); let runningState;
    do {
      try { runningState = JSON.parse(await cli(['container', 'inspect', '--format', '{{json .State}}', cancelName])); } catch {}
      if (!runningState?.Running) await delay(100);
    } while (!runningState?.Running && Date.now() < deadline);
    assert.equal(runningState?.Running, true);
    assert.equal((await call(longSource.url, undefined, 'DELETE')).status, 409, 'Running source is pinned');
    const cancelled = await call(cancelAccepted.body.job.status_url, undefined, 'DELETE'); assert.equal(cancelled.status, 200); assert.equal(cancelled.body.cancel_requested, true);
    const terminalCancel = await terminal(cancelAccepted.body.job.status_url);
    assert.equal(terminalCancel.status, 'cancelled'); assert.equal(terminalCancel.termination_confirmed, true); assert.deepEqual(terminalCancel.artifacts, []);
    report.cancellation = { confirmed_running_before_delete: true, termination_confirmed: true, artifacts: 0 };
    assert.equal(jobManager.running.size, 0); assert.equal(jobManager.queue.length, 0);
    for (const name of names) assert.equal(await cli(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}']), '');
    report.own_containers_created = names.length; report.own_containers_removed = true;
    assert.equal((await call(longSource.url, undefined, 'DELETE')).status, 200);
    assert.equal((await call(source.url, undefined, 'DELETE')).status, 200);
    report.source_pins_released = true;
    report.shared_budget_final = storageBudget.snapshot();
    checksPassed = true;
  } catch (error) {
    report.execution_failure = error.code || error.name || 'execution_failed';
    throw error;
  } finally {
    await cleanupSmoke({ report, checksPassed, names,
      closeServer: async () => { server.closeAllConnections(); await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); },
      closeRoutes: () => routes.close(),
      stopChildren: async () => {
        for (const child of children) if (!closedChildren.has(child)) child.kill('SIGKILL');
      },
      waitChildren: async () => {
        let timer;
        try { await Promise.race([Promise.all(closures), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Docker child closure unconfirmed')), 10000); })]); }
        finally { clearTimeout(timer); }
        assert.ok(children.every(child => closedChildren.has(child)));
      },
      removeContainer: name => cli(['container', 'rm', '--force', name]),
      containerAbsent: async name => await cli(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}']) === '',
      closeUploads: () => uploads.close(),
      removeRoot: () => removeSmokeRoot(root),
      persist: value => fsp.writeFile(reportPath, JSON.stringify(value, null, 2) + '\n'),
    });
  }
  console.log(JSON.stringify(report, null, 2));
}
assertReportSeparate(fixturePath, reportPath).then(() => withSmokeRoot({ report: initialReport, operation: main,
  persist: value => fsp.writeFile(reportPath, JSON.stringify(value, null, 2) + '\n'),
})).catch(error => { console.error(error.message); process.exitCode = 1; });

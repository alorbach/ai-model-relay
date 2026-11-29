'use strict';
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { deflateSync } = require('zlib');
const { spawn, spawnSync } = require('child_process');
const { createServer } = require('../src/server');
const { createBlenderRoutes } = require('../src/render-blender-routes');
const { JobManager } = require('../src/job-manager');
const origin = 'http://127.0.0.1:8787';
const real = process.env.RELAY_BLENDER_E2E === '1';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function chunk(type, body) {
  const data = Buffer.alloc(body.length + 12); data.writeUInt32BE(body.length); data.write(type, 4); body.copy(data, 8);
  let crc = 0xffffffff; for (const byte of data.subarray(4, -4)) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
  data.writeUInt32BE((crc ^ 0xffffffff) >>> 0, data.length - 4); return data;
}
const header = Buffer.alloc(13); header.writeUInt32BE(64); header.writeUInt32BE(64, 4); header[8] = 8; header[9] = 6;
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.alloc((64 * 4 + 1) * 64))), chunk('IEND', Buffer.alloc(0))]);
let starts = 0, removes = 0, hanging = false, unconfirmed = false, releaseRemoval;
function mockSpawn(executable, args) {
  args = args.slice(2); const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => { setImmediate(() => child.emit('close', -1)); };
  setImmediate(() => {
    const end = (value, code = 0) => { child.stdout.end(value); child.emit('close', code); };
    if (args[1] === 'create') end('a'.repeat(64));
    else if (args[1] === 'start') { starts++; if (!hanging) end('RELAY_FRAME:' + JSON.stringify({ index: 1, data: png.toString('base64') })); }
    else if (args[1] === 'inspect') end(JSON.stringify({ Running: false, Status: 'exited', ExitCode: 0, OOMKilled: false }));
    else if (args[1] === 'rm') { removes++; releaseRemoval = () => end(unconfirmed ? '' : args.at(-1), unconfirmed ? 1 : 0); setTimeout(() => releaseRemoval(), 40); }
    else if (args[1] === 'ls') { child.stdout.end(); child.emit('close', 1); }
    else throw new Error('Unexpected operation');
  }); return child;
}
function call(port, path, body, token = 'owner', method = 'POST', extra = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: { Origin: origin, 'X-Alorbach-Bridge-Token': token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...extra } }, res => {
      const parts = []; res.on('data', p => parts.push(p)); res.on('end', () => { const bytes = Buffer.concat(parts); resolve({ status: res.statusCode, bytes, body: res.headers['content-type'] === 'image/png' ? null : JSON.parse(bytes.toString()), headers: res.headers }); });
    }); req.on('error', reject); req.end(data);
  });
}
(async () => {
  const containers = [];
  const config = { enabled: true, labTrustedPythonOnly: true, dockerExecutable: real ? process.env.RELAY_SMOKE_DOCKER : process.execPath, imageId: real ? process.env.RELAY_SMOKE_IMAGE : 'sha256:' + 'a'.repeat(64), timeoutMs: real ? 15000 : 500, spawn: real ? (exe, args, options) => { if (args.includes('create')) containers.push(args[args.indexOf('--name') + 1]); return spawn(exe, args, options); } : mockSpawn };
  const server = createServer({ blenderSandbox: config, security: { MAX_BODY_BYTES: 12 * 1024 * 1024, normalizeOrigin: v => v, isLocalAddress: () => true, getPairing: () => ({ token: 'owner' }), validateBridgeToken: (o, t) => o === origin && ['owner', 'other'].includes(t) }, backends: {}, statusCache: {}, backgroundRefresh: false, maxConcurrent: 3 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); const port = server.address().port;
  const prefix = '/v1/relay/jobs/render/blender';
  const submit = (id, script = 'pass') => ({ request_id: id, payload: { script, size: 64, samples: 1 } });
  async function poll(url) { for (let i = 0; i < 300; i++) { const r = await call(port, url, undefined, 'owner', 'GET'); if (['completed', 'cancelled', 'failed', 'quarantined'].includes(r.body.job.status)) return r.body.job; await sleep(50); } throw new Error('Polling timed out'); }
  try {
    assert.strictEqual((await call(port, prefix, submit('unauthorized'), 'invalid')).status, 403);
    assert.strictEqual((await call(port, prefix + '?bridge_token=secret', submit('query'))).status, 400);
    assert.strictEqual((await call(port, prefix, submit('oversize', 'a'.repeat(256 * 1024 + 1)))).status, 400);
    assert.strictEqual((await call(port, prefix, { ...submit('unknown'), payload: { script: 'pass', labTrustedPythonOnly: true } })).status, 400);
    // A preexisting upscale holds the very same GPU lane.
    let release;
    const blocker = server.jobManager.run({ type: 'upscale', provider: 'local-upscale' }, () => new Promise(resolve => { release = () => resolve({ success: true }); }));
    await sleep(5);
    const script = real ? fs.readFileSync(require('path').join(__dirname, '../sandbox/blender/synthetic-scene.py'), 'utf8') : 'pass';
    const input = submit('render', script);
    const concurrent = await Promise.all([call(port, prefix, input), call(port, prefix, input)]);
    assert.ok(concurrent.every(r => r.status === 202)); const job = concurrent[0].body.job;
    assert.strictEqual(concurrent[1].body.job.id, job.id);
    assert.strictEqual(starts, 0); assert.strictEqual(job.status, 'queued');
    assert.strictEqual((await call(port, prefix, submit('render', 'different'))).status, 409);
    assert.strictEqual((await call(port, job.status_url, undefined, 'other', 'GET')).status, 404);
    assert.strictEqual((await call(port, job.cancel_url, undefined, 'other')).status, 404);
    assert.strictEqual((await call(port, job.status_url, undefined, 'other', 'DELETE')).status, 404);
    const queued = await call(port, prefix, submit('queued-cancel'));
    const queuedCancelled = await call(port, queued.body.job.status_url, undefined, 'owner', 'DELETE');
    assert.strictEqual(queuedCancelled.status, 200);
    assert.strictEqual(queuedCancelled.body.job.status, 'cancelled');
    assert.strictEqual((await poll(queued.body.job.status_url)).status, 'cancelled');
    release(); await blocker;
    const rendered = await poll(job.status_url);
    assert.strictEqual(rendered.status, 'completed', JSON.stringify(rendered));
    const renderedDownload = await call(port, rendered.artifacts[0].url, undefined, 'owner', 'GET');
    assert.strictEqual(renderedDownload.status, 200); assert.ok(renderedDownload.bytes.length > 50);
    assert.strictEqual((await call(port, rendered.artifacts[0].url, undefined, 'other', 'GET')).status, 404);
    if (!real) {
      assert.strictEqual(rendered.status, 'completed');
      const download = await call(port, rendered.artifacts[0].url, undefined, 'owner', 'GET'); assert.deepStrictEqual(download.bytes, png);
      assert.strictEqual((await call(port, rendered.artifacts[0].url, undefined, 'other', 'GET')).status, 404);
      assert.strictEqual(starts, 1); assert.strictEqual(removes, 1);
    }
    hanging = true;
    const cancelInput = submit('running-cancel', real ? 'import time\ntime.sleep(60)' : 'pass');
    const cancel = await call(port, prefix, cancelInput);
    if (real) await sleep(500); else { while (starts < 2) await sleep(5); }
    await call(port, cancel.body.job.cancel_url);
    let nextStarted = false;
    const next = server.jobManager.run({ provider: 'local-image', type: 'images' }, () => { nextStarted = true; return { success: true }; });
    if (!real) { await sleep(10); assert.strictEqual(nextStarted, false, 'GPU cannot be released before daemon removal'); }
    assert.strictEqual((await poll(cancel.body.job.status_url)).status, 'cancelled'); await next;
    assert.strictEqual(nextStarted, true);
    const timeout = await call(port, prefix, submit('timeout', real ? 'import time\ntime.sleep(60)' : 'pass'));
    const timed = await poll(timeout.body.job.status_url); assert.strictEqual(timed.status, 'failed'); assert.strictEqual(timed.code, 'blender_timeout'); assert.strictEqual(timed.termination_confirmed, true);
    if (!real) {
      unconfirmed = true;
      const quarantine = await call(port, prefix, submit('quarantine'));
      assert.strictEqual((await poll(quarantine.body.job.status_url)).status, 'quarantined');
      assert.ok(server.jobManager.snapshot().active.some(j => j.status === 'quarantined'));
      let overlapped = false; server.jobManager.run({ provider: 'local-upscale' }, () => { overlapped = true; return { success: true }; }); await sleep(20); assert.strictEqual(overlapped, false);
    }
    if (real) {
      assert.strictEqual(containers.length, 3, 'Only render, running cancel and timeout create containers');
      for (const name of containers) {
        const result = spawnSync(config.dockerExecutable, ['--host', process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock', 'container', 'inspect', name], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
        assert.notStrictEqual(result.status, 0); assert.match(result.stderr, /No such (object|container)/i);
      }
    }
    console.log(real ? 'Blender HTTP CUDA E2E: render, PNG download, queued/running cancel, timeout, owner/idempotency, shared GPU lane and independent absence of all 3 containers passed.' : 'Blender route mocks: 202, idempotency, auth/owner, GPU serialization, PNG, queued/running cancellation, timeout and quarantine passed.');
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  if (!real) for (const uncertain of [false, true]) {
    unconfirmed = uncertain; hanging = true;
    const baseline = starts;
    const shutdownServer = createServer({ blenderSandbox: config, security: { normalizeOrigin: v => v, isLocalAddress: () => true, getPairing: () => ({ token: 'owner' }), validateBridgeToken: (o, t) => o === origin && t === 'owner' }, backends: {}, statusCache: {}, backgroundRefresh: false });
    await new Promise(resolve => shutdownServer.listen(0, '127.0.0.1', resolve));
    await call(shutdownServer.address().port, prefix, submit('shutdown'));
    while (starts === baseline) await sleep(5);
    let ready = false;
    const shutdown = shutdownServer.prepareShutdown().then(() => { ready = true; });
    // Attach a rejection handler immediately; quarantine must reject readiness.
    const observed = shutdown.then(() => null, error => error);
    await sleep(10); assert.strictEqual(ready, false, 'Shutdown must await container removal');
    const error = await observed;
    assert.strictEqual(ready, !uncertain);
    if (uncertain) assert.match(error.message, /termination is unconfirmed/);
  }
  if (!real) console.log('Blender shutdown waits for daemon removal and rejects readiness on quarantine.');
  if (!real) {
    const manager = new JobManager();
    const routes = createBlenderRoutes({ config, jobManager: manager, security: {}, requirePairing: () => origin });
    let unblock, entered;
    const gate = new Promise(resolve => { unblock = resolve; });
    const reading = new Promise(resolve => { entered = resolve; });
    const data = Buffer.from(JSON.stringify(submit('shutdown-inflight')));
    const req = { url: prefix, method: 'POST', headers: { origin, 'x-alorbach-bridge-token': 'owner', 'content-type': 'application/json', 'content-length': String(data.length) }, destroy() {},
      async *[Symbol.asyncIterator]() { yield data.subarray(0, 1); entered(); await gate; yield data.subarray(1); } };
    let status;
    const res = { setHeader() {}, writeHead(code) { status = code; }, end() {} };
    const handling = routes.handle(req, res, new URL(prefix, origin));
    await reading;
    await routes.close();
    unblock(); await handling;
    assert.strictEqual(status, 503);
    assert.strictEqual(manager.snapshot().queued_count, 0);
    assert.strictEqual(manager.snapshot().running_count, 0);
    console.log('Blender shutdown prevents late admission from an in-flight body reader.');
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

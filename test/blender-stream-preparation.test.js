'use strict';
const assert = require('assert');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { createBlenderRoutes } = require('../src/render-blender-routes');
const { RenderArtifactStore } = require('../src/render-artifact-store');
const { JobManager } = require('../src/job-manager');
const origin = 'http://127.0.0.1:8787';
const prefix = '/v1/relay/jobs/render/blender';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  for (const mode of ['quota', 'open']) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'blender-preparation-'));
    const manager = new JobManager();
    let spawned = 0, released = false;
    const reserve = RenderArtifactStore.prototype.reserve;
    if (mode === 'quota') RenderArtifactStore.prototype.reserve = async () => { throw Object.assign(new Error('quota'), { code: 'LIMIT_EXCEEDED' }); };
    const routes = createBlenderRoutes({ config: { enabled: true, labTrustedPythonOnly: true, dockerExecutable: process.execPath, imageId: 'sha256:' + 'a'.repeat(64), artifactRoot: root, artifactPrivateRootConfirmed: true, spawn: () => { spawned++; throw new Error('No Docker may be started'); } }, jobManager: manager, security: {}, requirePairing: () => origin,
      uploads: { pin: async () => ({ sizeBytes: 4, open: async () => { throw new Error('source unavailable'); }, release: async () => { released = true; } }) } });
    async function call(url, body, method = 'POST') {
      const bytes = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0);
      const request = Readable.from([bytes]); request.url = url; request.method = method;
      request.headers = { origin, 'x-alorbach-bridge-token': 'owner', 'content-type': 'application/json', 'content-length': String(bytes.length) };
      let status, result;
      const response = { setHeader() {}, writeHead(code) { status = code; }, end(value) { result = JSON.parse(value); } };
      await routes.handle(request, response, new URL(url, origin));
      return { status, body: result };
    }
    try {
      const accepted = await call(prefix, { request_id: mode, payload: { upload_id: crypto.randomUUID(), input_type: 'python' } });
      assert.strictEqual(accepted.status, 202);
      let job;
      for (let i = 0; i < 50; i++) {
        job = (await call(accepted.body.job.status_url, undefined, 'GET')).body.job;
        if (job.status === 'failed' || job.status === 'quarantined') break;
        await wait(5);
      }
      assert.strictEqual(job.status, 'failed', JSON.stringify(job));
      assert.strictEqual(job.termination_confirmed, true);
      assert.strictEqual(job.code, mode === 'quota' ? 'blender_artifact_quota' : 'blender_preparation_failed');
      const next = manager.enqueue({ type: 'render', provider: 'local-image', resource: 'gpu' }, async () => ({ success: true, termination_confirmed: true }));
      const outcome = await Promise.race([next.promise, wait(500).then(() => { throw new Error('GPU lane stranded after preparation error'); })]);
      assert.strictEqual(outcome.success, true); assert.strictEqual(spawned, 0);
      for (let i = 0; i < 50 && !released; i++) await wait(5);
      assert.strictEqual(released, true);
    } finally {
      RenderArtifactStore.prototype.reserve = reserve;
      await routes.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  }
  console.log('Output quota and pinned.open failures before Docker release the strict GPU lane and upload lease.');
})().catch(error => { console.error(error); process.exitCode = 1; });

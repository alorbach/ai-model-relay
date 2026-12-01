'use strict';

const http = require('http');
const fs = require('fs/promises');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const { setTimeout: delay } = require('timers/promises');
const { EXPERIMENT_IMAGE, MAX_OUTPUT_BYTES } = require('../src/upscale-video-sandbox');
const { OPERATOR_VIDEO_PREFIX, OPERATOR_VIDEO_HEADER, VIDEO_ACCEPTANCE_FIXTURES } = require('../src/upscale-video-operator-acceptance');

const UPLOADS = '/v1/relay/render/uploads';
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'quarantined']);
const DEADLINE_MS = 31 * 60 * 1000; // At most the configured worker limit plus cleanup.
const CLEANUP_MS = 120000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const digest = value => createHash('sha256').update(value).digest('hex');

function client({ port, origin, bridgeToken, acceptanceToken }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof origin !== 'string' ||
      !/^https?:\/\//.test(origin) || new URL(origin).origin !== origin ||
      typeof bridgeToken !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(bridgeToken) ||
      typeof acceptanceToken !== 'string' || !SHA256.test(acceptanceToken)) throw new Error('invalid_acceptance_config');
  return function call(method, route, payload, headers = {}, options = {}) {
    const { artifact = false, responseLimit = MAX_OUTPUT_BYTES, jsonLimit = 65536, prefixBytes = 0, timeoutMs = 30000 } = options;
    if (!/^\/v1\/[a-zA-Z0-9_/-]+$/.test(route)) throw new Error('acceptance_route_invalid');
    const body = Buffer.isBuffer(payload) ? payload : payload === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload));
    return new Promise((resolve, reject) => {
      const request = http.request({ hostname: '127.0.0.1', port, path: route, method, agent: false, headers: {
        Origin: origin, 'X-Alorbach-Bridge-Token': bridgeToken, 'Content-Type': 'application/json', 'Content-Length': body.length,
        ...(route.startsWith(OPERATOR_VIDEO_PREFIX) ? { [OPERATOR_VIDEO_HEADER]: acceptanceToken } : {}), ...headers,
      } }, response => {
        const parts = [];
        const hash = createHash('sha256');
        let sizeBytes = 0;
        const prefix = Buffer.alloc(prefixBytes);
        const binary = artifact && response.statusCode === 200;
        response.on('data', chunk => {
          if (binary && sizeBytes < prefixBytes) chunk.copy(prefix, sizeBytes, 0, prefixBytes - sizeBytes);
          sizeBytes += chunk.length;
          if (sizeBytes > (binary ? responseLimit : jsonLimit)) return request.destroy(new Error('acceptance_response_limit'));
          if (binary) hash.update(chunk); else parts.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => {
          try {
            if (!response.complete) throw new Error('incomplete');
            resolve({ status: response.statusCode, headers: response.headers,
              ...(binary ? { sizeBytes, sha256: hash.digest('hex'), prefix } : { body: JSON.parse(Buffer.concat(parts).toString() || '{}') }) });
          } catch { reject(new Error('acceptance_response_invalid')); }
        });
      });
      const timer = setTimeout(() => request.destroy(new Error('acceptance_http_timeout')), timeoutMs);
      request.once('close', () => clearTimeout(timer));
      request.once('error', reject);
      request.end(body);
    });
  };
}

function expect(response, status, code) {
  if (response.status !== status || response.body?.success !== true) throw new Error(code);
  return response.body;
}

function boundedCleanup(call, now = () => performance.now()) {
  const deadline = now() + CLEANUP_MS;
  return (method, route) => {
    const remaining = Math.floor(deadline - now());
    if (remaining <= 0) throw new Error('acceptance_cleanup_timeout');
    return call(method, route, undefined, undefined, { timeoutMs: Math.min(remaining, 30000) });
  };
}

async function poll(call, route, validateJob, signal, deadlineMs = DEADLINE_MS) {
  const deadline = performance.now() + deadlineMs;
  while (performance.now() < deadline) {
    signal?.throwIfAborted();
    const { job } = expect(await call('GET', route), 200, 'acceptance_poll_rejected');
    if (!validateJob(job)) throw new Error('acceptance_poll_identity_invalid');
    if (TERMINAL.has(job?.status)) return job;
    await delay(200, undefined, { signal });
  }
  throw new Error('acceptance_poll_timeout');
}

async function runAcceptance({ port, origin, bridgeToken, acceptanceToken, signal, protectedSession = false, observe = () => {} }) {
  const call = client({ port, origin, bridgeToken, acceptanceToken });
  const report = { state: 'incomplete', scope: 'fixed synthetic fixture HTTP acceptance', serving_evidence: false, cases: [] };
  const fixtures = new Map();
  // Pin both inputs before any upload, with one extra byte to detect growth.
  for (const fixture of VIDEO_ACCEPTANCE_FIXTURES) {
    const file = await fs.open(path.join(__dirname, '../test/fixtures/upscale-video', `${fixture.name}.mkv`), 'r');
    let bytes;
    try {
      const parts = [];
      for await (const part of file.createReadStream({ start: 0, end: fixture.sizeBytes, autoClose: false })) parts.push(part);
      bytes = Buffer.concat(parts);
    } finally { await file.close(); }
    if (bytes.length !== fixture.sizeBytes || digest(bytes) !== fixture.sha256) throw new Error('acceptance_fixture_mismatch');
    fixtures.set(fixture.name, bytes);
  }
  const wrongAcceptanceToken = acceptanceToken === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64);
  for (const fixture of VIDEO_ACCEPTANCE_FIXTURES) {
    const bytes = fixtures.get(fixture.name);
    for (const scale of [2, 4]) {
      const result = { fixture: fixture.name, requested_scale: scale, input_size_bytes: bytes.length, input_sha256: fixture.sha256 };
      report.cases.push(result);
      const checks = { fixture: fixture.name, requested_scale: scale, admission_uncertain: false, upload_cleanup_confirmed: false,
        terminal_observed: false, worker_termination_confirmed: false, safe_to_stop: false };
      let uploadRoute, jobRoute, terminal, admissionUncertain = false, uploadUncertain = false, jobId;
      const belongsToCase = job => job?.id === jobId && job?.request_id === result.request_id &&
        job.status_url === jobRoute && job.cancel_url === `${jobRoute}/cancel` && job.acceptance_only === true &&
        job.serving_evidence === false && job.fixture === fixture.name && job.image_id === EXPERIMENT_IMAGE;
      const observeTerminal = value => {
        terminal = value;
        result.terminal_status = terminal.status;
        result.termination_confirmed = terminal.termination_confirmed === true && terminal.status !== 'quarantined';
        checks.terminal_observed = true;
        checks.worker_termination_confirmed = result.termination_confirmed;
      };
      try {
        signal?.throwIfAborted();
        uploadUncertain = true;
        const uploaded = expect(await call('POST', UPLOADS, { total_bytes: bytes.length, chunk_bytes: bytes.length, sha256: fixture.sha256 }), 201, 'acceptance_upload_rejected');
        if (!UUID.test(uploaded?.upload?.id || '') || uploaded.upload.totalBytes !== bytes.length ||
            uploaded.upload.sha256 !== fixture.sha256 || uploaded.upload.complete !== false) throw new Error('acceptance_upload_invalid');
        result.upload_id = uploaded.upload.id;
        uploadRoute = `${UPLOADS}/${result.upload_id}`;
        uploadUncertain = false;
        signal?.throwIfAborted();
        expect(await call('PUT', `${uploadRoute}/chunks/0`, bytes, { 'Content-Type': 'application/octet-stream', 'X-Upload-SHA256': fixture.sha256 }), 200, 'acceptance_chunk_rejected');
        signal?.throwIfAborted();
        const { upload } = expect(await call('POST', `${uploadRoute}/complete`), 200, 'acceptance_complete_rejected');
        if (upload?.id !== result.upload_id || upload.totalBytes !== bytes.length || upload.sha256 !== fixture.sha256 || upload.complete !== true) {
          throw new Error('acceptance_complete_invalid');
        }
        signal?.throwIfAborted();
        result.request_id = `operator-video-${randomUUID()}`;
        const request = { request_id: result.request_id, payload: { upload_id: result.upload_id, source_mime_type: 'video/x-matroska', scale } };
        admissionUncertain = true;
        const submit = () => call('POST', OPERATOR_VIDEO_PREFIX, request);
        // The standalone client retains idempotent recovery. A one-shot
        // protected session keeps any lost admission for supervised recovery.
        const response = await (protectedSession ? submit() : submit().catch(submit));
        result.admission_status = response.status;
        const admitted = expect(response, 202, 'acceptance_admission_rejected').job;
        if (!UUID.test(admitted?.id || '')) throw new Error('acceptance_admission_invalid');
        jobId = admitted.id;
        jobRoute = `${OPERATOR_VIDEO_PREFIX}/${jobId}`;
        if (!belongsToCase(admitted)) {
          jobRoute = undefined; // Never cancel a job described by an unbound reply.
          throw new Error('acceptance_admission_invalid');
        }
        // Establish exact request identity before polling or cancellation.
        admissionUncertain = false;
        result.job_id = jobId;
        result.image_id = admitted.image_id;
        observeTerminal(await poll(call, jobRoute, belongsToCase, signal));
        signal?.throwIfAborted();
        const artifactRoute = `${jobRoute}/artifacts/result`;
        const artifactOptions = { artifact: true, prefixBytes: 4 };
        const downloaded = await call('GET', artifactRoute, undefined, undefined, artifactOptions);
        result.artifact_status = downloaded.status;
        const artifacts = Array.isArray(terminal.artifacts) ? terminal.artifacts : [];
        const [artifact] = artifacts;
        if (terminal.status !== 'completed' || !result.termination_confirmed || terminal.content_verified !== true || artifacts.length !== 1 ||
            artifact?.url !== artifactRoute || artifact.mime_type !== 'video/x-matroska' || downloaded.status !== 200 ||
            downloaded.headers['content-type'] !== artifact.mime_type || downloaded.headers['content-length'] !== String(downloaded.sizeBytes) ||
            (protectedSession && downloaded.prefix?.toString('hex') !== '1a45dfa3') || !downloaded.sizeBytes ||
            artifact.sha256 !== downloaded.sha256 || artifact.size_bytes !== downloaded.sizeBytes) throw new Error('acceptance_artifact_unverified');
        result.output_size_bytes = downloaded.sizeBytes;
        result.output_sha256 = downloaded.sha256;
        result.server_content_verified = true;
        signal?.throwIfAborted();
        checks.wrong_bridge_token_artifact_status = (await call('GET', artifactRoute, undefined,
          { 'X-Alorbach-Bridge-Token': randomUUID() }, artifactOptions)).status;
        signal?.throwIfAborted();
        checks.wrong_video_token_artifact_status = (await call('GET', artifactRoute, undefined,
          { [OPERATOR_VIDEO_HEADER]: wrongAcceptanceToken }, artifactOptions)).status;
        signal?.throwIfAborted();
        checks.public_artifact_status = (await call('GET', `/v1/relay/jobs/render/upscale/${jobId}/artifacts/result`,
          undefined, undefined, artifactOptions)).status;
        if (checks.wrong_bridge_token_artifact_status !== 403 || checks.wrong_video_token_artifact_status !== 404 ||
            checks.public_artifact_status !== 404) throw new Error('acceptance_artifact_owner_unverified');
        result.state = 'fixture_http_passed';
      } catch (error) {
        const blocked = result.admission_status >= 400 && result.admission_status < 600;
        result.state = signal?.aborted ? 'interrupted' : blocked ? 'blocked' : 'failed';
        result.failure = /^acceptance_[a-z_]+$/.test(error?.message || '') ? error.message : 'acceptance_request_failed';
      } finally {
        const cleanup = boundedCleanup(call);
        if (jobRoute && !terminal) {
          try {
            result.cancel_status = (await cleanup('DELETE', jobRoute)).status;
            observeTerminal(await poll(cleanup, jobRoute, belongsToCase, undefined, 60000));
          } catch { result.termination_confirmed = false; }
        }
        if (uploadRoute && (!protectedSession || !result.request_id || result.termination_confirmed === true)) {
          try {
            // Terminal publication can precede completion of pin release.
            for (let attempt = 0; attempt < 20; attempt++) {
              const deleted = await cleanup('DELETE', uploadRoute);
              result.upload_delete_status = deleted.status;
              if (deleted.status === 200 && deleted.body?.success === true && deleted.body?.upload?.removed === true) {
                checks.upload_absence_status = (await cleanup('GET', uploadRoute)).status;
                checks.upload_cleanup_confirmed = checks.upload_absence_status === 404;
              }
              if (result.upload_delete_status !== 409 || !result.termination_confirmed) break;
              await delay(100);
            }
          } catch { result.upload_delete_status = null; }
        }
        if (admissionUncertain) {
          result.admission_uncertain = true;
          result.termination_confirmed = false;
        }
        checks.admission_uncertain = admissionUncertain;
        checks.upload_admission_uncertain = uploadUncertain;
        checks.safe_to_stop = !admissionUncertain && !uploadUncertain && (!uploadRoute || checks.upload_cleanup_confirmed) &&
          (!result.request_id || checks.worker_termination_confirmed);
        await observe(checks, result);
      }
      if (result.state !== 'fixture_http_passed' || !checks.safe_to_stop) return report;
    }
  }
  report.state = 'fixture_http_passed';
  return report;
}

module.exports = { client, boundedCleanup, runAcceptance };
if (require.main === module) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const [port, output] = process.argv.slice(2);
  runAcceptance({ port: Number(port), origin: process.env.AI_MODEL_RELAY_VIDEO_ACCEPTANCE_ORIGIN,
    bridgeToken: process.env.AI_MODEL_RELAY_VIDEO_ACCEPTANCE_BRIDGE_TOKEN,
    acceptanceToken: process.env.AI_MODEL_RELAY_VIDEO_ACCEPTANCE_TOKEN, signal: controller.signal }).then(async report => {
    const json = JSON.stringify(report, null, 2) + '\n';
    if (output) await fs.writeFile(output, json, { flag: 'wx', mode: 0o600 });
    process.stdout.write(json);
    if (report.state !== 'fixture_http_passed') process.exitCode = 1;
  }).catch(() => {
    console.error('Video fixture acceptance could not complete. Check the loopback port, pairing, operator configuration, fixtures and report destination.');
    process.exitCode = 1;
  }).finally(() => {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  });
}

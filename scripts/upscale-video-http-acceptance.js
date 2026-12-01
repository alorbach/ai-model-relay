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
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const digest = value => createHash('sha256').update(value).digest('hex');

function client({ port, origin, bridgeToken, acceptanceToken }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof origin !== 'string' ||
      !/^https?:\/\//.test(origin) || new URL(origin).origin !== origin ||
      typeof bridgeToken !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(bridgeToken) ||
      typeof acceptanceToken !== 'string' || !SHA256.test(acceptanceToken)) throw new Error('invalid_acceptance_config');
  return function call(method, route, payload, headers = {}, artifact = false) {
    const body = Buffer.isBuffer(payload) ? payload : payload === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload));
    return new Promise((resolve, reject) => {
      const request = http.request({ hostname: '127.0.0.1', port, path: route, method, agent: false, headers: {
        Origin: origin, 'X-Alorbach-Bridge-Token': bridgeToken, 'Content-Type': 'application/json', 'Content-Length': body.length,
        ...(route.startsWith(OPERATOR_VIDEO_PREFIX) ? { [OPERATOR_VIDEO_HEADER]: acceptanceToken } : {}), ...headers,
      } }, response => {
        const parts = [];
        const hash = createHash('sha256');
        let sizeBytes = 0;
        const binary = artifact && response.statusCode === 200;
        response.on('data', chunk => {
          sizeBytes += chunk.length;
          if (sizeBytes > (binary ? MAX_OUTPUT_BYTES : 65536)) return request.destroy(new Error('acceptance_response_limit'));
          if (binary) hash.update(chunk); else parts.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => {
          try {
            resolve({ status: response.statusCode, headers: response.headers,
              ...(binary ? { sizeBytes, sha256: hash.digest('hex') } : { body: JSON.parse(Buffer.concat(parts).toString() || '{}') }) });
          } catch { reject(new Error('acceptance_response_invalid')); }
        });
      });
      const timer = setTimeout(() => request.destroy(new Error('acceptance_http_timeout')), 30000);
      request.once('close', () => clearTimeout(timer));
      request.once('error', reject);
      request.end(body);
    });
  };
}

function expect(response, status, code) {
  if (response.status !== status || response.body?.success === false) throw new Error(code);
  return response.body;
}

async function poll(call, route, signal, deadlineMs = DEADLINE_MS) {
  const deadline = performance.now() + deadlineMs;
  while (performance.now() < deadline) {
    signal?.throwIfAborted();
    const { job } = expect(await call('GET', route), 200, 'acceptance_poll_rejected');
    if (TERMINAL.has(job?.status)) return job;
    await delay(200, undefined, { signal });
  }
  throw new Error('acceptance_poll_timeout');
}

async function runAcceptance({ port, origin, bridgeToken, acceptanceToken, signal }) {
  const call = client({ port, origin, bridgeToken, acceptanceToken });
  const report = { state: 'incomplete', scope: 'fixed synthetic fixture HTTP acceptance', serving_evidence: false, cases: [] };
  for (const fixture of VIDEO_ACCEPTANCE_FIXTURES) {
    const bytes = await fs.readFile(path.join(__dirname, '../test/fixtures/upscale-video', `${fixture.name}.mkv`));
    if (bytes.length !== fixture.sizeBytes || digest(bytes) !== fixture.sha256) throw new Error('acceptance_fixture_mismatch');
    for (const scale of [2, 4]) {
      const result = { fixture: fixture.name, requested_scale: scale, input_size_bytes: bytes.length, input_sha256: fixture.sha256 };
      report.cases.push(result);
      let uploadRoute, jobRoute, terminal, admissionUncertain = false;
      try {
        signal?.throwIfAborted();
        const uploaded = expect(await call('POST', UPLOADS, { total_bytes: bytes.length, chunk_bytes: bytes.length, sha256: fixture.sha256 }), 201, 'acceptance_upload_rejected');
        if (!UUID.test(uploaded?.upload?.id || '')) throw new Error('acceptance_upload_id_invalid');
        result.upload_id = uploaded.upload.id;
        uploadRoute = `${UPLOADS}/${result.upload_id}`;
        expect(await call('PUT', `${uploadRoute}/chunks/0`, bytes, { 'Content-Type': 'application/octet-stream', 'X-Upload-SHA256': fixture.sha256 }), 200, 'acceptance_chunk_rejected');
        expect(await call('POST', `${uploadRoute}/complete`), 200, 'acceptance_complete_rejected');
        signal?.throwIfAborted();
        result.request_id = `operator-video-${randomUUID()}`;
        const request = { request_id: result.request_id, payload: { upload_id: result.upload_id, source_mime_type: 'video/x-matroska', scale } };
        admissionUncertain = true;
        let retriedAdmission = false;
        const response = await call('POST', OPERATOR_VIDEO_PREFIX, request).catch(() => {
          retriedAdmission = true;
          return call('POST', OPERATOR_VIDEO_PREFIX, request); // Recover a lost 202 by idempotent replay.
        });
        result.admission_status = response.status;
        if (response.status === 202 && UUID.test(response.body?.job?.id || '')) jobRoute = `${OPERATOR_VIDEO_PREFIX}/${response.body.job.id}`;
        admissionUncertain = !jobRoute && (retriedAdmission || response.status === 202);
        const admitted = expect(response, 202, 'acceptance_admission_rejected').job;
        if (!jobRoute || admitted.request_id !== result.request_id || admitted.status_url !== jobRoute || admitted.acceptance_only !== true || admitted.serving_evidence !== false ||
            admitted.fixture !== fixture.name || admitted.image_id !== EXPERIMENT_IMAGE) throw new Error('acceptance_admission_invalid');
        result.job_id = admitted.id;
        result.image_id = admitted.image_id;
        terminal = await poll(call, jobRoute, signal);
        result.terminal_status = terminal.status;
        result.termination_confirmed = terminal.termination_confirmed === true;
        if (terminal.id !== admitted.id || terminal.acceptance_only !== true || terminal.serving_evidence !== false ||
            terminal.image_id !== admitted.image_id || terminal.fixture !== fixture.name) throw new Error('acceptance_terminal_invalid');
        const artifactRoute = `${jobRoute}/artifacts/result`;
        const downloaded = await call('GET', artifactRoute, undefined, undefined, true);
        result.artifact_status = downloaded.status;
        const artifacts = Array.isArray(terminal.artifacts) ? terminal.artifacts : [];
        const [artifact] = artifacts;
        if (terminal.status !== 'completed' || !result.termination_confirmed || terminal.content_verified !== true || artifacts.length !== 1 ||
            artifact?.url !== artifactRoute || artifact.mime_type !== 'video/x-matroska' || downloaded.status !== 200 ||
            downloaded.headers['content-type'] !== artifact.mime_type || !downloaded.sizeBytes ||
            artifact.sha256 !== downloaded.sha256 || artifact.size_bytes !== downloaded.sizeBytes) throw new Error('acceptance_artifact_unverified');
        result.output_size_bytes = downloaded.sizeBytes;
        result.output_sha256 = downloaded.sha256;
        result.server_content_verified = true;
        result.state = 'fixture_http_passed';
      } catch (error) {
        const blocked = !admissionUncertain && result.admission_status >= 400 && result.admission_status < 600;
        result.state = signal?.aborted ? 'interrupted' : blocked ? 'blocked' : 'failed';
        result.failure = /^acceptance_[a-z_]+$/.test(error?.message || '') ? error.message : 'acceptance_request_failed';
      } finally {
        if (jobRoute && !terminal) {
          try {
            result.cancel_status = (await call('DELETE', jobRoute)).status;
            const stopped = await poll(call, jobRoute, undefined, 60000);
            result.terminal_status = stopped.status;
            result.termination_confirmed = stopped.termination_confirmed === true;
          } catch { result.termination_confirmed = false; }
        }
        if (uploadRoute) {
          try {
            // Terminal publication can precede completion of pin release.
            for (let attempt = 0; attempt < 20; attempt++) {
              result.upload_delete_status = (await call('DELETE', uploadRoute)).status;
              if (result.upload_delete_status !== 409 || !result.termination_confirmed) break;
              await delay(100);
            }
          } catch { result.upload_delete_status = null; }
        }
        if (admissionUncertain) {
          result.admission_uncertain = true;
          result.termination_confirmed = false;
        }
      }
      if (result.state !== 'fixture_http_passed' || result.upload_delete_status !== 200) return report;
    }
  }
  report.state = 'fixture_http_passed';
  return report;
}

module.exports = { runAcceptance };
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

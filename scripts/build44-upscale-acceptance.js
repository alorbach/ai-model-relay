'use strict';

const fs = require('fs/promises');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const { isDeepStrictEqual } = require('util');
const { client, runAcceptance: runVideo } = require('./upscale-video-http-acceptance');
const { png, payload } = require('./upscale-image-acceptance');
const { CANDIDATE_IMAGE_ID, CANDIDATE_WORKER_SHA256, PROFILES } = require('../src/upscale-image-sandbox');
const { OPERATOR_IMAGE_UPSCALE_PATH: IMAGE_ROUTE } = require('../src/upscale-image-e2e');
const { VIDEO_ACCEPTANCE_FIXTURES } = require('../src/upscale-video-operator-acceptance');
const { MODELS: VIDEO_MODELS } = require('../src/upscale-sandbox');

const SCOPE = 'operator-e2e-session-v1';
const IMAGE_FIXTURE_SHA256 = '7416003a9713d2e17575c48d599a1d9ac8ff6714953cd8da796a937cdc7efc04';
const IMAGE_MODELS = Object.freeze(['realesrgan-x2plus', 'realesrgan-x4plus', 'drct-classical-x4', 'hat-s-classical-x4']
  .map(model => `model-relay:local-upscale:${model}`));
const digest = value => createHash('sha256').update(value).digest('hex');
const emptyVideoReport = () => ({ state: 'incomplete', scope: 'fixed synthetic fixture HTTP acceptance', serving_evidence: false, cases: [] });
const terminal = new Set(['completed', 'failed', 'cancelled']);
const pngArtifact = { artifact: true, prefixBytes: 33, responseLimit: 1024 ** 2 };
const ERROR_CODES = new Set(['acceptance_image_fixture_invalid', 'acceptance_queue_unverified', 'acceptance_video_queue_unverified',
  'acceptance_image_termination_unconfirmed', 'acceptance_image_completion_invalid', 'acceptance_image_owner_unverified',
  'acceptance_image_artifact_invalid', 'acceptance_image_failure_artifact_present', 'acceptance_http_timeout', 'acceptance_response_invalid']);
const failure = error => ERROR_CODES.has(error?.message) ? error.message : 'acceptance_request_failed';

async function queue(call, port) {
  const { status, body } = await call('GET', '/v1/status', undefined, { Origin: `http://127.0.0.1:${port}` }, { jsonLimit: 4 * 1024 ** 2 });
  const jobs = body?.jobs;
  if (status !== 200 || body.success !== true || jobs?.running_count !== 0 || jobs.queued_count !== 0 ||
      !Array.isArray(jobs.active) || jobs.active.length || !Array.isArray(jobs.queued) || jobs.queued.length || !Array.isArray(jobs.recent)) {
    throw new Error('acceptance_queue_unverified');
  }
  return jobs.recent;
}

function findTerminalJob(recent, requestId, model, type, status, queueJobId) {
  const matches = recent.filter(value => value?.request_id === requestId);
  const [job] = matches;
  if (matches.length !== 1 || job.model !== model || job.type !== type || job.status !== status ||
      job.provider !== 'local-upscale' || job.quarantined || !Number.isSafeInteger(job.id) || job.id <= 0 ||
      (queueJobId !== undefined && job.id !== queueJobId) || !Number.isSafeInteger(job.finished_at) || job.finished_at <= 0 ||
      recent.some(other => other !== job && other?.id === job.id)) {
    throw new Error('acceptance_queue_unverified');
  }
  return job;
}

async function runImage(call, config, fixture, model, result, signal) {
  const profile = PROFILES[model], scale = profile.scale;
  const { source_bytes: bytes, ...metadata } = payload(scale, fixture);
  const request = { ...metadata, model, provider: 'local-upscale', source_checksum: IMAGE_FIXTURE_SHA256 };
  const jobToken = randomUUID(), requestHash = digest(JSON.stringify(request));
  const artifactRoute = `${IMAGE_ROUTE}/${result.request_id}/artifact`;
  const cancel = async () => {
    try { result.cancel_status = (await call('POST', `${IMAGE_ROUTE}/cancel`, { request_id: result.request_id })).status; }
    catch { result.cancel_status = null; }
  };
  let cancellation;
  const onAbort = () => { cancellation ??= cancel(); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await call('POST', IMAGE_ROUTE, bytes, {
      'Content-Type': 'image/png', 'X-Alorbach-Request-Id': result.request_id, 'X-Alorbach-Job-Token': jobToken,
      'X-Alorbach-Request-Hash': requestHash, 'X-Alorbach-Upscale-Payload': Buffer.from(JSON.stringify(request)).toString('base64url'),
    }, { timeoutMs: 240000 });
    result.http_status = response.status;
    const body = response.body;
    if (typeof body?.operator_test === 'boolean') result.operator_test = body.operator_test;
    if (typeof body?.publication_approved === 'boolean') result.publication_approved = body.publication_approved;
    if (body?.termination_confirmed !== true) throw new Error('acceptance_image_termination_unconfirmed');
    let status;
    if (response.status === 200 && body.success === true && body.request_id === result.request_id && Number.isSafeInteger(body.local_job_id)) status = 'completed';
    else if (response.status === 409 && body.success === false && body.category === 'cancelled') status = 'cancelled';
    else if ([400, 503, 504].includes(response.status) && body.success === false) status = 'failed';
    else throw new Error('acceptance_image_completion_invalid');
    result.queue_job_id = findTerminalJob(await queue(call, config.port), result.request_id, model, 'upscale', status, body.local_job_id).id;
    result.terminal_status = status;
    result.termination_confirmed = true;
    if (status !== 'completed') {
      result.artifact_status = (await call('GET', artifactRoute, undefined, undefined, pngArtifact)).status;
      if (result.artifact_status !== 404) throw new Error('acceptance_image_failure_artifact_present');
      result.outcome = status;
      return;
    }
    signal?.throwIfAborted();
    const { output, provenance } = body.response || {};
    const completion = body.gateway_completion;
    if (body.operator_test !== true || body.publication_approved !== false || body.sandboxed !== true ||
        body.image_id !== CANDIDATE_IMAGE_ID || body.worker_sha256 !== CANDIDATE_WORKER_SHA256 ||
        body.artifact_url !== artifactRoute || body.response?.model !== model || completion?.job_token !== jobToken ||
        completion.request_hash !== requestHash || !isDeepStrictEqual(completion.result, body.response) ||
        provenance?.model_id !== model || provenance.native_scale !== scale || provenance.weight_checksum !== profile.checksum) {
      throw new Error('acceptance_image_completion_invalid');
    }
    const { width, height } = request.output_print;
    const artifact = await call('GET', artifactRoute, undefined, undefined, pngArtifact);
    result.artifact_status = artifact.status;
    if (artifact.status !== 200 || artifact.sizeBytes < 33 || artifact.headers['content-type'] !== 'image/png' ||
        artifact.headers['content-length'] !== String(artifact.sizeBytes) || output?.width !== width || output?.height !== height ||
        output.mime_type !== 'image/png' || output.byte_size !== artifact.sizeBytes || output.checksum !== artifact.sha256 ||
        artifact.prefix.toString('hex', 0, 8) !== '89504e470d0a1a0a' || artifact.prefix.readUInt32BE(8) !== 13 ||
        artifact.prefix.toString('ascii', 12, 16) !== 'IHDR' || artifact.prefix.readUInt32BE(16) !== width ||
        artifact.prefix.readUInt32BE(20) !== height || artifact.prefix[24] !== 8 || artifact.prefix[25] !== 2) {
      throw new Error('acceptance_image_artifact_invalid');
    }
    result.output_sha256 = artifact.sha256;
    result.output_size_bytes = artifact.sizeBytes;
    result.output_width = width;
    result.output_height = height;
    result.output_integrity_verified = true;
    signal?.throwIfAborted();
    result.wrong_bridge_token_artifact_status = (await call('GET', artifactRoute, undefined,
      { 'X-Alorbach-Bridge-Token': randomUUID() }, pngArtifact)).status;
    signal?.throwIfAborted();
    result.public_artifact_status = (await call('GET', `/v1/relay/jobs/${result.request_id}/artifact`, undefined, undefined, pngArtifact)).status;
    if (result.wrong_bridge_token_artifact_status !== 403 || result.public_artifact_status !== 404) {
      throw new Error('acceptance_image_owner_unverified');
    }
    result.outcome = 'passed';
  } catch (error) {
    result.failure = failure(error);
    result.outcome = result.termination_confirmed ? 'failed' : 'uncertain';
    if (!result.termination_confirmed) onAbort();
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await cancellation;
  }
}

async function runSession(config, signal) {
  const { port, sessionId, trayPid, serverPid } = config;
  if (!/^[a-f0-9]{32}$/.test(sessionId) || ![trayPid, serverPid].every(pid => Number.isInteger(pid) && pid > 0) || trayPid === serverPid) {
    throw new Error('acceptance_config_invalid');
  }
  const call = client(config);
  const session = { scope: SCOPE, session_id: sessionId, relay_port: port, tray_pid: trayPid, server_pid: serverPid,
    started_at: new Date().toISOString(), coordinator_single_session: true, serving_evidence: false,
    image_fixture_sha256: IMAGE_FIXTURE_SHA256, image_cases: [], video_checks: [], state: 'incomplete', safe_to_stop: false };
  let video = emptyVideoReport();
  try {
    const fixture = png();
    if (fixture.length !== 932 || digest(fixture) !== IMAGE_FIXTURE_SHA256) throw new Error('acceptance_image_fixture_invalid');
    await queue(call, port);
    for (const model of IMAGE_MODELS) {
      if (signal?.aborted) break;
      const result = { model, request_id: `operator-image-${randomUUID()}`, outcome: 'uncertain', terminal_status: 'unconfirmed',
        termination_confirmed: false, output_integrity_verified: false };
      session.image_cases.push(result);
      await runImage(call, config, fixture, model, result, signal);
      if (result.outcome !== 'passed') break;
    }
    if (!signal?.aborted && session.image_cases.length === IMAGE_MODELS.length && session.image_cases.every(result => result.outcome === 'passed')) {
      video = await runVideo({ ...config, signal, protectedSession: true, async observe(checks, result) {
        session.video_checks.push(checks);
        if (result.job_id && checks.worker_termination_confirmed) {
          try {
            const queueJob = findTerminalJob(await queue(call, port), result.job_id, VIDEO_MODELS[result.requested_scale],
              'upscale-video-acceptance', result.terminal_status);
            checks.job_id = result.job_id;
            checks.request_id = result.request_id;
            checks.queue_job_id = queueJob.id;
            checks.queue_request_id = queueJob.request_id;
          } catch {
            checks.safe_to_stop = false;
            session.failure = 'acceptance_video_queue_unverified';
          }
        }
      } });
    }
    await queue(call, port);
    const queueIds = [...session.image_cases, ...session.video_checks].map(result => result.queue_job_id).filter(id => id !== undefined);
    session.safe_to_stop = !signal?.aborted && session.image_cases.every(result => result.termination_confirmed) &&
      video.cases.length === session.video_checks.length && session.video_checks.every(check => check.safe_to_stop) &&
      new Set(queueIds).size === queueIds.length;
    if (session.safe_to_stop && session.image_cases.length === IMAGE_MODELS.length && session.image_cases.every(result => result.outcome === 'passed') &&
        video.state === 'fixture_http_passed' && video.cases.length === 2 * VIDEO_ACCEPTANCE_FIXTURES.length) {
      session.state = 'passed';
    }
  } catch (error) {
    session.failure = failure(error);
    // Future faults in the video harness must never discard already observed
    // case evidence or let this process authorize a stop.
  }
  session.completed_at = new Date().toISOString();
  return { session, video };
}

function privateControl(input, controller) {
  const buffer = Buffer.alloc(8192);
  let bytes = 0, configured = false, onData, onClosed;
  const ready = new Promise((resolve, reject) => {
    onClosed = () => {
      controller.abort();
      reject(new Error('acceptance_control_closed'));
    };
    onData = part => {
      try {
        if (configured) { controller.abort(); return; }
        const newline = part.indexOf(10);
        const length = newline === -1 ? part.length : newline;
        if (bytes + length > buffer.length) { onClosed(); return; }
        part.copy(buffer, bytes, 0, length);
        bytes += length;
        if (newline === -1) return;
        const config = JSON.parse(buffer.toString('utf8', 0, bytes));
        configured = true;
        if (newline + 1 !== part.length) controller.abort();
        resolve(config);
      } catch {
        onClosed();
      } finally {
        part.fill(0);
        if (configured || controller.signal.aborted) buffer.fill(0);
      }
    };
  });
  controller.signal.addEventListener('abort', onClosed, { once: true });
  input.on('data', onData);
  for (const event of ['end', 'close', 'error']) input.once(event, onClosed);
  return {
    ready,
    close() {
      input.off('data', onData);
      for (const event of ['end', 'close', 'error']) input.off(event, onClosed);
      controller.signal.removeEventListener('abort', onClosed);
      input.destroy();
      buffer.fill(0);
    },
  };
}

async function writeNew(destination, contents) {
  const file = await fs.open(destination, 'wx', 0o600);
  try { await file.writeFile(contents); await file.sync(); }
  finally { await file.close(); }
}

async function main() {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const deadline = setTimeout(stop, 30 * 60 * 1000);
  let control;
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const [directory] = process.argv.slice(2);
    if (process.argv.length !== 3 || !directory || !path.isAbsolute(directory)) throw new Error('acceptance_config_invalid');
    control = privateControl(process.stdin, controller);
    const { session, video } = await runSession(await control.ready, controller.signal);
    const videoJson = JSON.stringify(video, null, 2) + '\n';
    session.video_report_sha256 = digest(videoJson);
    await writeNew(path.join(directory, 'video-report.json'), videoJson);
    // The Windows launcher publishes this after validating the exact listener
    // and cleanup again, with an exclusive move on the same protected volume.
    await writeNew(path.join(directory, 'session-result.pending.json'), JSON.stringify(session, null, 2) + '\n');
  } finally {
    clearTimeout(deadline);
    control?.close();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

module.exports = { runSession, IMAGE_MODELS, IMAGE_FIXTURE_SHA256, privateControl, queue, findTerminalJob, writeNew };
if (require.main === module) main().catch(() => { process.exitCode = 1; });

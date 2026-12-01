'use strict';

const fs = require('fs/promises');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const { setTimeout: delay } = require('timers/promises');
const { client, boundedCleanup } = require('./upscale-video-http-acceptance');
const { findTerminalJob, queue } = require('./build44-upscale-acceptance');
const { EXPERIMENT_IMAGE, MAX_INPUT_BYTES } = require('../src/upscale-video-sandbox');
const { MODELS } = require('../src/upscale-sandbox');
const { OPERATOR_VIDEO_PREFIX, OPERATOR_VIDEO_HEADER, VIDEO_ACCEPTANCE_FIXTURES, VIDEO_FAULT_CASES,
  VIDEO_BARRIER_CASES, VIDEO_BARRIER_PAUSED, VIDEO_BARRIER_WORKER_SHA256, VIDEO_BARRIER_TIMEOUT_MS,
  VIDEO_OOM_CASE, VIDEO_OOM_SPEC, VIDEO_OOM_WORKER_SHA256, VIDEO_OOM_LIMIT_BYTES, VIDEO_OOM_ALLOCATION_BYTES } = require('../src/upscale-video-operator-acceptance');

const UPLOADS = '/v1/relay/render/uploads';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'quarantined']);
const CASE_DEADLINE_MS = 120000;
const CHUNK_BYTES = 1024 ** 2;
const TERMINAL_CODES = new Set(['upscale_artifact_invalid', 'upscale_artifact_quota', 'upscale_cancelled',
  'upscale_timeout', 'upscale_acceptance_barrier_unverified', 'upscale_cuda_allocator_oom', 'upscale_acceptance_oom_unverified', 'upscale_termination_unconfirmed',
  'upscale_storage_cleanup_unconfirmed', 'local_job_cancelled', 'local_gpu_termination_unconfirmed']);
const FAILURE_CODES = new Set(['job_identity_unverified', 'observation_deadline', 'upload_admission_unverified', 'upload_chunk_rejected',
  'upload_finalization_unverified', 'unexpected_size_rejection', 'job_admission_unverified', 'oversized_job_admitted',
  'termination_unconfirmed', 'control_download_unverified', 'fault_cleanup_or_artifact_unverified', 'media_rejection_unverified',
  'artifact_owner_scope_unverified', 'cuda_forward_barrier_unverified', 'cuda_forward_stop_unverified', 'cuda_allocator_oom_unverified']);
const digest = value => createHash('sha256').update(value).digest('hex');
const healthyControl = label => ({ label, fixture: VIDEO_ACCEPTANCE_FIXTURES[0], scale: 2, expected: 'completed' });
const testedFault = label => ({ label, caseName: label, ...VIDEO_FAULT_CASES[label] });
const PLAN = [
  healthyControl('initial-control'),
  ...['truncated', 'extra-video', 'oversize-dimensions'].map(testedFault),
  { label: 'oversize-bytes', scale: 2, expected: 'size-limit' }, healthyControl('after-rejections'),
];
const LIFECYCLE_PLAN = [...Object.entries(VIDEO_BARRIER_CASES).map(([label, spec]) => ({ label, caseName: label, barrier: true, ...spec })),
  healthyControl('after-lifecycle')];
const ALLOCATOR_OOM_PLAN = [{ label: VIDEO_OOM_CASE, caseName: VIDEO_OOM_CASE, allocatorOom: true, ...VIDEO_OOM_SPEC }, healthyControl('after-allocator-oom')];

function requireObservation(ok, code) {
  if (!ok) throw new Error(code);
}

async function loadFixtures(plan) {
  const fixtures = new Map();
  for (const { fixture } of plan) {
    if (!fixture || fixtures.has(fixture.name)) continue;
    const source = await fs.open(path.join(__dirname, '../test/fixtures/upscale-video', `${fixture.name}.mkv`), 'r');
    try {
      const chunks = [];
      for await (const chunk of source.createReadStream({ start: 0, end: fixture.sizeBytes, autoClose: false })) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      requireObservation(bytes.length === fixture.sizeBytes && digest(bytes) === fixture.sha256, 'fixture_digest_mismatch');
      fixtures.set(fixture.name, bytes);
    } finally { await source.close(); }
  }
  return fixtures;
}

async function waitForJob(call, route, matchJob, signal, deadlineMs, isObserved) {
  const deadline = performance.now() + deadlineMs;
  while (performance.now() < deadline) {
    signal?.throwIfAborted();
    const timeoutMs = Math.max(1, Math.min(30000, Math.floor(deadline - performance.now())));
    const response = await call('GET', route, undefined, undefined, { timeoutMs });
    const job = response.body?.job;
    requireObservation(response.status === 200 && response.body?.success === true && matchJob(job), 'job_identity_unverified');
    if (TERMINAL.has(job.status) || isObserved?.(job)) return job;
    await delay(50, undefined, { signal });
  }
  throw new Error('observation_deadline');
}

async function runCase(call, spec, bytes, signal, wrongAcceptanceToken) {
  const result = { case: spec.label, expected: spec.expected, input_size_bytes: bytes.length,
    input_sha256: digest(bytes), requested_scale: spec.scale, state: 'failed' };
  let uploadRoute, jobRoute, jobId, terminal, admissionUncertain = false, uploadUncertain = false;
  const workerSha = spec.allocatorOom ? VIDEO_OOM_WORKER_SHA256 : spec.barrier ? VIDEO_BARRIER_WORKER_SHA256 : undefined;
  const matchesJob = job => job?.id === jobId && job.request_id === result.request_id && job.status_url === jobRoute &&
    job.cancel_url === `${jobRoute}/cancel` && job.acceptance_only === true && job.serving_evidence === false &&
    job.image_id === EXPERIMENT_IMAGE && job.fixture === spec.fixture?.name && job.acceptance_case === spec.caseName &&
    job.acceptance_worker_sha256 === workerSha;
  const recordTerminal = value => {
    terminal = value;
    result.terminal_status = value.status;
    result.terminal_code = TERMINAL_CODES.has(value.code) ? value.code : null;
    result.termination_confirmed = value.termination_confirmed === true && value.status !== 'quarantined';
    if (typeof value.content_verified === 'boolean') result.server_content_verified = value.content_verified;
    if (Array.isArray(value.artifacts)) result.artifact_count = value.artifacts.length;
    const observations = value.acceptance_observations;
    if (spec.caseName) {
      result.producer_cleanup_confirmed = observations?.producer_cleanup_confirmed === true;
      const verifierCleaned = observations?.verifier_cleanup_confirmed;
      result.verifier_cleanup_confirmed = typeof verifierCleaned === 'boolean' ? verifierCleaned : null;
      if (workerSha) {
        result.worker_sha256 = value.acceptance_worker_sha256;
        result.storage_cleanup_confirmed = observations?.storage_cleanup_confirmed === true;
      }
      if (spec.barrier) {
        result.cuda_forward_barrier_observed = observations?.cuda_forward_barrier_observed === true;
        result.stop_at_cuda_forward_barrier = ['cancelled', 'barrier_timeout'].includes(observations?.stop_at_cuda_forward_barrier)
          ? observations.stop_at_cuda_forward_barrier : null;
      }
    }
  };
  try {
    signal?.throwIfAborted();
    uploadUncertain = true;
    const created = await call('POST', UPLOADS, { total_bytes: bytes.length, chunk_bytes: Math.min(bytes.length, CHUNK_BYTES), sha256: result.input_sha256 });
    const createdUpload = created.body?.upload;
    requireObservation(created.status === 201 && created.body?.success === true && UUID.test(createdUpload?.id || '') &&
      createdUpload.totalBytes === bytes.length && createdUpload.sha256 === result.input_sha256 && createdUpload.complete === false,
    'upload_admission_unverified');
    result.upload_id = createdUpload.id;
    uploadRoute = `${UPLOADS}/${createdUpload.id}`;
    uploadUncertain = false;
    for (let offset = 0, index = 0; offset < bytes.length; offset += CHUNK_BYTES, index++) {
      signal?.throwIfAborted();
      const chunk = bytes.subarray(offset, offset + CHUNK_BYTES);
      const written = await call('PUT', `${uploadRoute}/chunks/${index}`, chunk,
        { 'Content-Type': 'application/octet-stream', 'X-Upload-SHA256': digest(chunk) });
      requireObservation(written.status === 200 && written.body?.success === true, 'upload_chunk_rejected');
    }
    signal?.throwIfAborted();
    const finalized = await call('POST', `${uploadRoute}/complete`);
    const upload = finalized.body?.upload;
    requireObservation(finalized.status === 200 && finalized.body?.success === true && upload?.id === result.upload_id &&
      upload.totalBytes === bytes.length && upload.sha256 === result.input_sha256 && upload.complete === true, 'upload_finalization_unverified');
    signal?.throwIfAborted();
    result.request_id = `operator-fault-${randomUUID()}`;
    admissionUncertain = true;
    const submitted = await call('POST', OPERATOR_VIDEO_PREFIX, { request_id: result.request_id,
      ...(spec.caseName ? { acceptance_case: spec.caseName } : {}),
      payload: { upload_id: result.upload_id, source_mime_type: 'video/x-matroska', scale: spec.scale } });
    result.admission_status = submitted.status;
    if (submitted.status === 413 && submitted.body?.success === false && submitted.body?.code === 'upscale_input_limit') {
      admissionUncertain = false;
      requireObservation(spec.expected === 'size-limit', 'unexpected_size_rejection');
      result.terminal_code = 'upscale_input_limit';
      result.state = 'passed';
      return result;
    }
    const admitted = submitted.body?.job;
    requireObservation(submitted.status === 202 && submitted.body?.success === true && UUID.test(admitted?.id || ''), 'job_admission_unverified');
    jobId = admitted.id;
    jobRoute = `${OPERATOR_VIDEO_PREFIX}/${jobId}`;
    if (!matchesJob(admitted)) {
      jobRoute = undefined;
      throw new Error('job_identity_unverified');
    }
    admissionUncertain = false;
    result.job_id = jobId;
    requireObservation(spec.expected !== 'size-limit', 'oversized_job_admitted');
    if (spec.barrier) {
      const progress = await waitForJob(call, jobRoute, matchesJob, signal, CASE_DEADLINE_MS,
        job => job.status === 'running' && job.inference_phase === VIDEO_BARRIER_PAUSED);
      if (TERMINAL.has(progress.status)) recordTerminal(progress);
      requireObservation(progress.status === 'running' && progress.inference_phase === VIDEO_BARRIER_PAUSED &&
        progress.acceptance_observations?.cuda_forward_barrier_observed === true, 'cuda_forward_barrier_unverified');
      result.inference_phase = progress.inference_phase;
      result.worker_sha256 = progress.acceptance_worker_sha256;
      if (spec.caseName === 'cancel-running') {
        signal?.throwIfAborted();
        const cancel = await call('POST', `${jobRoute}/cancel`);
        result.owner_cancel_status = cancel.status;
        requireObservation(cancel.status === 200 && cancel.body?.success === true && cancel.body.cancel_requested === true &&
          matchesJob(cancel.body.job), 'cuda_forward_stop_unverified');
      }
    }
    recordTerminal(await waitForJob(call, jobRoute, matchesJob, signal, CASE_DEADLINE_MS));
    signal?.throwIfAborted();
    const artifactRoute = `${jobRoute}/artifacts/result`;
    const artifact = await call('GET', artifactRoute, undefined, undefined, { artifact: true, prefixBytes: 4 });
    result.artifact_status = artifact.status;
    requireObservation(result.termination_confirmed && Array.isArray(terminal.artifacts), 'termination_unconfirmed');
    if (spec.expected === 'completed') {
      const [manifest] = terminal.artifacts;
      requireObservation(terminal.status === 'completed' && terminal.content_verified === true && terminal.artifacts.length === 1 &&
        artifact.status === 200 && manifest?.url === artifactRoute && artifact.headers['content-type'] === 'video/x-matroska' &&
        artifact.headers['content-length'] === String(artifact.sizeBytes) && artifact.prefix?.toString('hex') === '1a45dfa3' &&
        manifest.size_bytes === artifact.sizeBytes && manifest.sha256 === artifact.sha256, 'control_download_unverified');
      result.output_sha256 = artifact.sha256;
      result.output_size_bytes = artifact.sizeBytes;
    } else {
      requireObservation(artifact.status === 404 && terminal.artifacts.length === 0 && terminal.content_verified === false &&
        result.producer_cleanup_confirmed && result.verifier_cleanup_confirmed !== false, 'fault_cleanup_or_artifact_unverified');
      if (spec.barrier) {
        const cancellation = spec.caseName === 'cancel-running';
        requireObservation(terminal.status === (cancellation ? 'cancelled' : 'failed') &&
          result.terminal_code === (cancellation ? 'local_job_cancelled' : 'upscale_timeout') &&
          result.cuda_forward_barrier_observed && result.storage_cleanup_confirmed && result.verifier_cleanup_confirmed === null &&
          result.stop_at_cuda_forward_barrier === (cancellation ? 'cancelled' : 'barrier_timeout'), 'cuda_forward_stop_unverified');
      } else if (spec.allocatorOom) {
        requireObservation(terminal.status === 'failed' && result.terminal_code === 'upscale_cuda_allocator_oom' &&
          result.storage_cleanup_confirmed && result.verifier_cleanup_confirmed === null, 'cuda_allocator_oom_unverified');
      } else {
        requireObservation(terminal.status === 'failed' && result.terminal_code === 'upscale_artifact_invalid', 'media_rejection_unverified');
      }
    }
    if (wrongAcceptanceToken) {
      signal?.throwIfAborted();
      const options = { artifact: true };
      const [wrongPairing, wrongOperator, publicArtifact] = await Promise.all([
        call('GET', artifactRoute, undefined, { 'X-Alorbach-Bridge-Token': randomUUID() }, options),
        call('GET', artifactRoute, undefined, { [OPERATOR_VIDEO_HEADER]: wrongAcceptanceToken }, options),
        call('GET', `/v1/relay/jobs/render/upscale/${jobId}/artifacts/result`, undefined, undefined, options),
      ]);
      result.wrong_pairing_artifact_status = wrongPairing.status;
      result.wrong_operator_artifact_status = wrongOperator.status;
      result.public_artifact_status = publicArtifact.status;
      requireObservation(wrongPairing.status === 403 && wrongOperator.status === 404 && publicArtifact.status === 404, 'artifact_owner_scope_unverified');
    }
    result.state = 'passed';
  } catch (error) {
    result.failure = signal?.aborted ? 'interrupted' : FAILURE_CODES.has(error?.message) ? error.message : 'acceptance_request_failed';
  } finally {
    const cleanup = boundedCleanup(call);
    if (jobRoute && !terminal) {
      try {
        if (spec.caseName === 'cancel-running') {
          const progress = await waitForJob(cleanup, jobRoute, matchesJob, undefined, 60000,
            job => job.status === 'running' && job.inference_phase === VIDEO_BARRIER_PAUSED);
          if (TERMINAL.has(progress.status)) recordTerminal(progress);
          else result.cleanup_cancel_status = (await cleanup('DELETE', jobRoute)).status;
        } else if (spec.caseName !== 'timeout-running') {
          result.cleanup_cancel_status = (await cleanup('DELETE', jobRoute)).status;
        }
        if (!terminal) recordTerminal(await waitForJob(cleanup, jobRoute, matchesJob, undefined, 60000));
      } catch { result.termination_confirmed = false; }
    }
    if (wrongAcceptanceToken && terminal && result.termination_confirmed && terminal.status !== 'completed' && result.artifact_status === undefined) {
      try { result.artifact_status = (await cleanup('GET', `${jobRoute}/artifacts/result`)).status; }
      catch { /* Absence remains unconfirmed. */ }
    }
    if (uploadRoute && !admissionUncertain && (!jobRoute || result.termination_confirmed === true)) {
      try {
        for (let attempt = 0; attempt < 20; attempt++) {
          const deletion = await cleanup('DELETE', uploadRoute);
          result.upload_delete_status = deletion.status;
          if (deletion.status === 200 && deletion.body?.success === true && deletion.body?.upload?.removed === true) {
            result.upload_absence_status = (await cleanup('GET', uploadRoute)).status;
            break;
          }
          if (deletion.status !== 409) break;
          await delay(100);
        }
      } catch { result.upload_delete_status = null; }
    }
    const artifactAccountedFor = !jobRoute || !wrongAcceptanceToken || (terminal?.status === 'completed'
      ? result.artifact_count === 1 && result.server_content_verified === true && result.artifact_status === 200 &&
        Number.isSafeInteger(result.output_size_bytes) && result.output_size_bytes > 0 && /^[a-f0-9]{64}$/.test(result.output_sha256)
      : result.artifact_count === 0 && result.server_content_verified === false && result.artifact_status === 404);
    result.safe_to_stop = !admissionUncertain && !uploadUncertain && (!uploadRoute || result.upload_absence_status === 404) &&
      (!jobRoute || (result.termination_confirmed === true && (!workerSha || result.storage_cleanup_confirmed))) && artifactAccountedFor;
    if (admissionUncertain) result.admission_uncertain = true;
    if (uploadUncertain) result.upload_admission_uncertain = true;
  }
  return result;
}

async function runFaultAcceptance(config, signal, { protectedSession = false, observe = () => true } = {}) {
  const call = client(config);
  const report = { state: 'incomplete', scope: 'fixed video rejection and recovery HTTP acceptance', serving_evidence: false, cases: [],
    blocked_cases: { 'cancel-running': 'cuda_synchronized_marker_unavailable', 'timeout-running': 'cuda_synchronized_marker_unavailable' } };
  const fixtures = await loadFixtures(PLAN);
  signal?.throwIfAborted();
  const ready = await call('GET', OPERATOR_VIDEO_PREFIX);
  if (ready.status !== 200 || ready.body?.success !== true || ready.body.fault_acceptance !== true ||
      ready.body.serving_evidence !== false || ready.body.image_id !== EXPERIMENT_IMAGE) {
    report.failure = 'operator_fault_acceptance_unavailable';
    return report;
  }
  report.image_id = EXPERIMENT_IMAGE;
  const wrongAcceptanceToken = protectedSession && (config.acceptanceToken === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64));
  for (const spec of PLAN) {
    const bytes = spec.fixture ? fixtures.get(spec.fixture.name) : Buffer.alloc(MAX_INPUT_BYTES + 1);
    const result = await runCase(call, spec, bytes, signal, wrongAcceptanceToken);
    report.cases.push(result);
    const observed = await observe(result);
    if (result.state !== 'passed' || !result.safe_to_stop || !observed) return report;
  }
  report.state = 'fixture_rejections_passed';
  return report;
}

async function runVideoLifecycleAcceptance(config, signal, { allocatorOom = false } = {}) {
  const call = client(config);
  const report = { state: 'incomplete', scope: allocatorOom ? 'video process-local CUDA allocator OOM acceptance' : 'post-CUDA-forward video lifecycle acceptance', serving_evidence: false,
    safe_to_stop: false, cases: [] };
  try {
    signal?.throwIfAborted();
    const ready = await call('GET', OPERATOR_VIDEO_PREFIX);
    if (ready.status !== 200 || ready.body?.success !== true || ready.body.fault_acceptance !== true ||
        ready.body.lifecycle_acceptance !== true || ready.body.serving_evidence !== false || ready.body.image_id !== EXPERIMENT_IMAGE ||
        (allocatorOom ? ready.body.allocator_oom_worker_sha256 !== VIDEO_OOM_WORKER_SHA256 :
          ready.body.lifecycle_worker_sha256 !== VIDEO_BARRIER_WORKER_SHA256 || ready.body.lifecycle_timeout_ms !== VIDEO_BARRIER_TIMEOUT_MS)) {
      report.failure = 'operator_lifecycle_acceptance_unavailable';
      return report;
    }
    report.image_id = EXPERIMENT_IMAGE;
    if (allocatorOom) {
      report.worker_sha256 = VIDEO_OOM_WORKER_SHA256;
      report.allocator_limit_bytes = VIDEO_OOM_LIMIT_BYTES;
      report.requested_allocation_bytes = VIDEO_OOM_ALLOCATION_BYTES;
    } else {
      report.worker_sha256 = VIDEO_BARRIER_WORKER_SHA256;
      report.timeout_after_barrier_ms = VIDEO_BARRIER_TIMEOUT_MS;
    }
    const plan = allocatorOom ? ALLOCATOR_OOM_PLAN : LIFECYCLE_PLAN;
    const fixtures = await loadFixtures(plan);
    const wrongAcceptanceToken = config.acceptanceToken === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64);
    let before = await queue(call, config.port);
    for (const spec of plan) {
      report.safe_to_stop = false;
      const result = await runCase(call, spec, fixtures.get(spec.fixture.name), signal, wrongAcceptanceToken);
      report.cases.push(result);
      const after = await queue(call, config.port);
      const prior = new Map(before.map(job => [job?.id, job?.request_id]));
      const changed = after.filter(job => !prior.has(job?.id) || prior.get(job?.id) !== job?.request_id);
      if (result.job_id && result.termination_confirmed) {
        const observed = findTerminalJob(after, result.job_id, MODELS[spec.scale], 'upscale-video-acceptance', result.terminal_status);
        requireObservation(changed.length === 1 && changed[0] === observed && !prior.has(observed.id), 'acceptance_queue_unverified');
        result.queue_job_id = observed.id;
        result.queue_request_id = observed.request_id;
      } else {
        requireObservation(changed.length === 0, 'acceptance_queue_unverified');
      }
      report.safe_to_stop = result.safe_to_stop && !signal?.aborted;
      if (result.state !== 'passed' || !report.safe_to_stop) return report;
      before = after;
    }
    report.state = 'passed';
  } catch {
    report.safe_to_stop = false;
    report.failure = signal?.aborted ? 'interrupted' : 'acceptance_lifecycle_unverified';
  }
  return report;
}

module.exports = { runFaultAcceptance, runVideoLifecycleAcceptance };
if (require.main === module) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const args = process.argv.slice(2);
  const allocatorOom = args[0] === '--allocator-oom';
  const lifecycle = allocatorOom || args[0] === '--lifecycle';
  const [port, output] = lifecycle ? args.slice(1) : args;
  const run = lifecycle ? runVideoLifecycleAcceptance : runFaultAcceptance;
  run({ port: Number(port), origin: process.env.AI_MODEL_RELAY_VIDEO_ACCEPTANCE_ORIGIN,
    bridgeToken: process.env.AI_MODEL_RELAY_VIDEO_ACCEPTANCE_BRIDGE_TOKEN,
    acceptanceToken: process.env.AI_MODEL_RELAY_VIDEO_ACCEPTANCE_TOKEN }, controller.signal, { allocatorOom }).then(async report => {
    const json = JSON.stringify(report, null, 2) + '\n';
    if (output) await fs.writeFile(output, json, { flag: 'wx', mode: 0o600 });
    process.stdout.write(json);
    if (report.state !== (lifecycle ? 'passed' : 'fixture_rejections_passed')) process.exitCode = 1;
  }).catch(() => {
    console.error('Video fault acceptance could not complete. Check the operator configuration and report destination.');
    process.exitCode = 1;
  }).finally(() => {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  });
}

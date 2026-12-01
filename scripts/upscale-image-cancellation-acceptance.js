'use strict';

const { createHash, randomUUID } = require('crypto');
const { setTimeout: delay } = require('timers/promises');
const { client } = require('./upscale-video-http-acceptance');
const { png } = require('./upscale-image-acceptance');
const { privateControl } = require('./build44-upscale-acceptance');
const { OPERATOR_IMAGE_UPSCALE_PATH: PATH } = require('../src/upscale-image-e2e');
const { CANDIDATE_IMAGE_ID } = require('../src/upscale-image-sandbox');
const { CANCELLATION_SETTINGS, CANCELLATION_PAUSED_PHASE, CANCELLATION_WORKER_SHA256, CANCELLATION_FIXTURE_SHA256, CANCELLATION_FIXTURE_SIZE } = require('../src/upscale-image-cancellation');

const WINDOW_MS = 90000;
const digest = value => createHash('sha256').update(value).digest('hex');
const assertCase = (condition, code) => { if (!condition) throw new Error(code); };
const terminal = new Set(['cancelled', 'failed', 'completed']);
const artifact = { artifact: true, responseLimit: 256 * 1024 ** 2 };

async function runImageCancellationAcceptance(config, { signal, windowMs = WINDOW_MS } = {}) {
  const call = client({ ...config, acceptanceToken: '0'.repeat(64) });
  const bytes = png(1024, 1024);
  assertCase(bytes.length === CANCELLATION_FIXTURE_SIZE && digest(bytes) === CANCELLATION_FIXTURE_SHA256, 'fixture_pin_mismatch');
  const requestId = `operator-image-cancel-${randomUUID()}`;
  const request = { ...CANCELLATION_SETTINGS, provider: 'local-upscale', source_checksum: CANCELLATION_FIXTURE_SHA256 };
  const headers = { 'Content-Type': 'image/png', 'X-Alorbach-Request-Id': requestId, 'X-Alorbach-Job-Token': randomUUID(),
    'X-Alorbach-Request-Hash': digest(JSON.stringify(request)), 'X-Alorbach-Upscale-Payload': Buffer.from(JSON.stringify(request)).toString('base64url') };
  const submit = extra => call('POST', PATH, bytes, { ...headers, ...extra }, { timeoutMs: 155000 });
  const statusPath = `${PATH}/${requestId}/status`, artifactPath = `${PATH}/${requestId}/artifact`, cancelPath = `${PATH}/cancel`;
  const publicArtifact = `/v1/relay/jobs/${requestId}/artifact`, publicCancel = '/v1/relay/jobs/upscale/cancel';
  const status = () => call('GET', statusPath, undefined, undefined, { timeoutMs: 3000 });
  const cancel = (requireBarrier, overrides) => call('POST', cancelPath,
    { request_id: requestId, require_cuda_forward_barrier: requireBarrier }, overrides, { timeoutMs: 5000 });
  const wrongToken = { 'X-Alorbach-Bridge-Token': randomUUID() };
  const foreignOrigin = config.origin === 'https://other-image.invalid' ? 'https://foreign-image.invalid' : 'https://other-image.invalid';
  const wrongOrigin = { Origin: foreignOrigin };
  const report = { state: 'incomplete', model: CANCELLATION_SETTINGS.model, image_id: CANDIDATE_IMAGE_ID,
    worker_sha256: CANCELLATION_WORKER_SHA256, fixture_sha256: CANCELLATION_FIXTURE_SHA256,
    request_id: requestId, admission_attempted: false, serving_evidence: false, termination_confirmed: false };
  let pending, submission, requestFinished = false, stage = 'owner_submission_checks_failed';
  try {
    signal?.throwIfAborted();
    const [tokenSubmit, originSubmit] = await Promise.all([submit(wrongToken), submit(wrongOrigin)]);
    report.wrong_token_submit_status = tokenSubmit.status;
    report.wrong_origin_submit_status = originSubmit.status;
    assertCase(tokenSubmit.status === 403 && originSubmit.status === 403, stage);
    signal?.throwIfAborted();

    stage = 'inference_progress_unconfirmed';
    report.admission_attempted = true;
    pending = submit().then(value => submission = value, () => null).finally(() => { requestFinished = true; });
    let active;
    const deadline = performance.now() + windowMs;
    while (!requestFinished && performance.now() < deadline) {
      signal?.throwIfAborted();
      const progress = await status();
      if (progress.status === 200) {
        const job = progress.body;
        assertCase(job.success === true && job.request_id === requestId && job.worker_sha256 === CANCELLATION_WORKER_SHA256 &&
          Number.isSafeInteger(job.local_job_id) && job.local_job_id > 0, stage);
        if (job.status === 'running' && job.inference_phase === CANCELLATION_PAUSED_PHASE) { active = job; break; }
        if (job.inference_phase === 'inference_ended' || job.inference_phase === 'worker_closed' || terminal.has(job.status)) break;
      } else assertCase(progress.status === 404, stage);
      await delay(50, undefined, { signal });
    }
    assertCase(active, stage);
    report.local_job_id = active.local_job_id;
    report.running_phase = active.inference_phase;

    stage = 'owner_running_checks_failed';
    const [tokenStatus, originStatus, tokenCancel, originCancel, ordinaryCancel] = await Promise.all([
      call('GET', statusPath, undefined, wrongToken), call('GET', statusPath, undefined, wrongOrigin),
      cancel(true, wrongToken), cancel(true, wrongOrigin), call('POST', publicCancel, { request_id: requestId }),
    ]);
    Object.assign(report, { wrong_token_progress_status: tokenStatus.status, wrong_origin_progress_status: originStatus.status,
      wrong_token_cancel_status: tokenCancel.status, wrong_origin_cancel_status: originCancel.status, public_cancel_status: ordinaryCancel.status });
    assertCase([tokenStatus, originStatus, tokenCancel, originCancel].every(response => response.status === 403) && ordinaryCancel.status === 404, stage);
    signal?.throwIfAborted();

    stage = 'inference_cancel_unconfirmed';
    const accepted = await cancel(true);
    report.owner_cancel_status = accepted.status;
    assertCase(accepted.status === 200 && accepted.body.success === true && accepted.body.status === 'cancelling' &&
      accepted.body.request_id === requestId && accepted.body.local_job_id === active.local_job_id &&
      accepted.body.worker_sha256 === CANCELLATION_WORKER_SHA256 && accepted.body.cuda_forward_barrier_observed === true, stage);
    report.cuda_forward_barrier_observed_at_cancel = true;

    stage = 'inference_cancel_completion_unverified';
    const completion = await pending;
    const completed = completion?.body;
    const final = await status();
    assertCase(completion?.status === 409 && completed.success === false && completed.category === 'cancelled' &&
      completed.termination_confirmed === true && completed.cuda_forward_barrier_observed === true && completed.attach_cli_signal_request_accepted === true &&
      completed.worker_sha256 === CANCELLATION_WORKER_SHA256 && completed.request_id === requestId && completed.local_job_id === active.local_job_id &&
      final.status === 200 && final.body.success === true && final.body.status === 'cancelled' && final.body.termination_confirmed === true && final.body.request_id === requestId &&
      final.body.local_job_id === active.local_job_id && final.body.worker_sha256 === CANCELLATION_WORKER_SHA256, stage);
    report.termination_confirmed = true;
    report.terminal_status = final.body.status;
    report.attach_cli_signal_request_accepted = true;
    report.submission_terminal_status = completion.status;

    stage = 'cancelled_artifact_checks_failed';
    const [ownerDownload, tokenDownload, originDownload, publicDownload] = await Promise.all([
      call('GET', artifactPath, undefined, undefined, artifact), call('GET', artifactPath, undefined, wrongToken, artifact),
      call('GET', artifactPath, undefined, wrongOrigin, artifact), call('GET', publicArtifact, undefined, undefined, artifact),
    ]);
    Object.assign(report, { owner_artifact_status: ownerDownload.status, wrong_token_artifact_status: tokenDownload.status,
      wrong_origin_artifact_status: originDownload.status, public_artifact_status: publicDownload.status });
    assertCase(ownerDownload.status === 404 && tokenDownload.status === 403 && originDownload.status === 403 && publicDownload.status === 404, stage);
    report.state = 'passed';
  } catch {
    report.failure = stage;
  } finally {
    if (pending && !report.termination_confirmed) {
      try {
        // A transport failure can settle the client promise while the Relay
        // still owns work under this authenticated request ID.
        if (!requestFinished || !submission) report.cleanup_cancel_status = (await cancel(false)).status;
      } catch { /* No cancellation acknowledgement proves terminal cleanup. */ }
      await pending;
      try {
        const final = await status();
        report.termination_confirmed = submission?.body?.termination_confirmed === true && final.status === 200 &&
          final.body.success === true && final.body.request_id === requestId && final.body.worker_sha256 === CANCELLATION_WORKER_SHA256 &&
          Number.isSafeInteger(final.body.local_job_id) && final.body.local_job_id > 0 &&
          (report.local_job_id === undefined || final.body.local_job_id === report.local_job_id) &&
          final.body.termination_confirmed === true && terminal.has(final.body.status);
        if (report.termination_confirmed) {
          report.local_job_id = final.body.local_job_id;
          report.terminal_status = final.body.status;
          report.submission_terminal_status = submission.status;
        }
      } catch { /* Keep termination unconfirmed. */ }
    }
    if (pending && report.termination_confirmed && report.owner_artifact_status === undefined) {
      try { report.owner_artifact_status = (await call('GET', artifactPath, undefined, undefined, { ...artifact, timeoutMs: 5000 })).status; }
      catch { /* A missing download response is no proof of artifact absence. */ }
    }
  }
  return report;
}

async function main() {
  const controller = new AbortController();
  const stop = () => controller.abort();
  let control;
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    assertCase(process.argv.length === 2, 'invalid_acceptance_config');
    control = privateControl(process.stdin, controller);
    const report = await runImageCancellationAcceptance(await control.ready, { signal: controller.signal });
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exitCode = report.state === 'passed' ? 0 : 1;
  } catch {
    process.stderr.write('Image cancellation acceptance could not run.\n');
    process.exitCode = 1;
  } finally {
    control?.close();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

if (require.main === module) void main();
module.exports = { runImageCancellationAcceptance };

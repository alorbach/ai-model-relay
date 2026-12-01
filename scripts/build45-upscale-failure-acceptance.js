'use strict';

const path = require('path');
const { createHash } = require('crypto');
const { client } = require('./upscale-video-http-acceptance');
const { findTerminalJob, privateControl, queue, writeNew } = require('./build44-upscale-acceptance');
const { runImageCancellationAcceptance } = require('./upscale-image-cancellation-acceptance');
const { runFaultAcceptance } = require('./upscale-video-fault-acceptance');
const { MODELS } = require('../src/upscale-sandbox');

const SCOPE = 'operator-failure-session-v1';
const EXPECTED_CASES = ['initial-control', 'truncated', 'extra-video', 'oversize-dimensions', 'oversize-bytes', 'after-rejections'];
const emptyVideoReport = () => ({ state: 'incomplete', scope: 'fixed video rejection and recovery HTTP acceptance', serving_evidence: false,
  cases: [], blocked_cases: { 'cancel-running': 'cuda_synchronized_marker_unavailable', 'timeout-running': 'cuda_synchronized_marker_unavailable' } });

function assertQueueChange(before, after, expectedJob) {
  const prior = new Map(before.map(job => [job?.id, job?.request_id]));
  const changes = after.filter(job => !prior.has(job?.id) || prior.get(job?.id) !== job?.request_id);
  if ((!expectedJob && changes.length) || (expectedJob && (changes.length !== 1 || changes[0] !== expectedJob))) {
    throw new Error('acceptance_unexpected_queue_change');
  }
}

async function runFailureSession(config, signal) {
  const { port, sessionId, trayPid, serverPid } = config;
  if (!/^[a-f0-9]{32}$/.test(sessionId) || ![trayPid, serverPid].every(pid => Number.isSafeInteger(pid) && pid > 0) || trayPid === serverPid) {
    throw new Error('acceptance_config_invalid');
  }
  const call = client(config);
  const session = { scope: SCOPE, session_id: sessionId, relay_port: port, tray_pid: trayPid, server_pid: serverPid,
    started_at: new Date().toISOString(), coordinator_single_session: true, serving_evidence: false,
    image_queue: null, video_checks: [], state: 'incomplete', safe_to_stop: false };
  let image = { state: 'incomplete', serving_evidence: false, termination_confirmed: false }, video = emptyVideoReport();
  const ids = new Set();
  const remember = value => {
    if (ids.has(value.id)) throw new Error('acceptance_duplicate_queue_id');
    ids.add(value.id);
  };
  try {
    let before = await queue(call, port);
    image = await runImageCancellationAcceptance(config, { signal });
    const after = await queue(call, port);
    if (image.admission_attempted && image.termination_confirmed && [200, 409, 503, 504, 400].includes(image.submission_terminal_status)) {
      const observed = findTerminalJob(after, image.request_id, image.model, 'upscale', image.terminal_status, image.local_job_id);
      assertQueueChange(before, after, observed);
      remember(observed);
      session.image_queue = { request_id: image.request_id, queue_request_id: observed.request_id,
        queue_job_id: observed.id, terminal_status: observed.status };
    } else {
      assertQueueChange(before, after);
    }
    let videoSafe = true;
    if (!signal?.aborted && image.state === 'passed' && session.image_queue) {
      before = after;
      video = await runFaultAcceptance(config, signal, { protectedSession: true, async observe(result) {
        const check = { case: result.case, safe_to_stop: false };
        session.video_checks.push(check);
        try {
          const current = await queue(call, port);
          if (result.job_id && result.termination_confirmed) {
            const observed = findTerminalJob(current, result.job_id, MODELS[result.requested_scale],
              'upscale-video-acceptance', result.terminal_status);
            assertQueueChange(before, current, observed);
            remember(observed);
            Object.assign(check, { job_id: result.job_id, request_id: result.request_id, queue_job_id: observed.id,
              queue_request_id: observed.request_id, terminal_status: observed.status });
          } else {
            assertQueueChange(before, current);
            check.no_queue_admission_observed = true;
          }
          before = current;
          check.safe_to_stop = result.safe_to_stop === true && !result.admission_uncertain &&
            !result.upload_admission_uncertain && (!result.job_id || result.termination_confirmed === true);
        } catch {
          session.failure = 'acceptance_video_queue_unverified';
        }
        videoSafe = videoSafe && check.safe_to_stop;
        return check.safe_to_stop;
      } });
    } else {
      before = after;
    }
    assertQueueChange(before, await queue(call, port));
    const imageSafe = (Boolean(session.image_queue) && image.owner_artifact_status === 404) || (image.admission_attempted === false &&
      image.wrong_token_submit_status === 403 && image.wrong_origin_submit_status === 403);
    session.safe_to_stop = !signal?.aborted && imageSafe && videoSafe && session.video_checks.length === video.cases.length;
    if (session.safe_to_stop && image.state === 'passed' && video.state === 'fixture_rejections_passed' &&
        video.cases.length === EXPECTED_CASES.length && video.cases.every((item, index) => item.case === EXPECTED_CASES[index] && item.state === 'passed')) {
      session.state = 'passed';
    }
  } catch {
    session.failure = 'acceptance_lifecycle_unverified';
  }
  session.completed_at = new Date().toISOString();
  return { session, image, video };
}

async function writeCandidate(directory, { session, image, video }) {
  for (const [filename, evidence, hashField] of [
    ['image-cancellation-report.json', image, 'image_report_sha256'],
    ['video-fault-report.json', video, 'video_report_sha256'],
  ]) {
    const json = JSON.stringify(evidence, null, 2) + '\n';
    session[hashField] = createHash('sha256').update(json).digest('hex');
    await writeNew(path.join(directory, filename), json);
  }
  await writeNew(path.join(directory, 'session-result.pending.json'), JSON.stringify(session, null, 2) + '\n');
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
    await writeCandidate(directory, await runFailureSession(await control.ready, controller.signal));
  } finally {
    clearTimeout(deadline);
    control?.close();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

module.exports = { runFailureSession };
if (require.main === module) main().catch(() => { process.exitCode = 1; });

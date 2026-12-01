'use strict';

const crypto = require('crypto');
const { JobManager } = require('./job-manager');
const { createUpscaleImageSandbox, validateImageUpscalePayload, IMAGE_ID, WORKER_SHA256, CANDIDATE_IMAGE_ID, CANDIDATE_WORKER_SHA256, MODELS, PROFILES, LIMITS } = require('./upscale-image-sandbox');
const { MIGRATABLE_MODELS } = require('./upscale-image-models');
const { imageModelAdmission, savedRestrictedUseAcknowledgement, hasRestrictedUseAcknowledgement } = require('./upscale-image-consent');
const { OPERATOR_IMAGE_UPSCALE_PATH, createOperatorImageUpscaleContext } = require('./upscale-image-e2e');
const { CANCELLATION_PAUSED_PHASE } = require('./upscale-image-cancellation');
const SUBMIT = '/v1/relay/jobs/upscale', CANCEL = SUBMIT + '/cancel';
const ARTIFACT = /^\/v1\/relay\/jobs\/([^/]+)\/artifact$/;
const OPERATOR_ARTIFACT = new RegExp(`^${OPERATOR_IMAGE_UPSCALE_PATH}/([^/]+)/artifact$`);
const OPERATOR_STATUS = new RegExp(`^${OPERATOR_IMAGE_UPSCALE_PATH}/([^/]+)/status$`);
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
function imageUpscaleConfigFromEnv(env = process.env) {
  return { enforceSandbox: env.AI_MODEL_RELAY_IMAGE_UPSCALE_ENFORCE_SANDBOX === '1',
    enabled: env.AI_MODEL_RELAY_IMAGE_UPSCALE_ENABLED === '1',
    dockerExecutable: env.AI_MODEL_RELAY_IMAGE_UPSCALE_DOCKER || '', imageId: env.AI_MODEL_RELAY_IMAGE_UPSCALE_IMAGE || '',
    candidateImageId: env.AI_MODEL_RELAY_IMAGE_UPSCALE_CANDIDATE_IMAGE || '',
    candidateEvidence: { image_id: env.AI_MODEL_RELAY_IMAGE_UPSCALE_CANDIDATE_VALIDATED_IMAGE || '',
      worker_sha256: env.AI_MODEL_RELAY_IMAGE_UPSCALE_CANDIDATE_VALIDATED_WORKER || '' },
    migrations: Object.fromEntries(Object.entries(MIGRATABLE_MODELS).map(([name, model]) => {
      const prefix = `AI_MODEL_RELAY_IMAGE_UPSCALE_${name}_`;
      return [model, { enabled: env[prefix + 'SANDBOX'] === '1', cuda_verified: env[prefix + 'CUDA_VERIFIED'] === '1',
        integrity_verified: env[prefix + 'INTEGRITY_VERIFIED'] === '1' }];
    })),
    validationEvidence: { image_id: env.AI_MODEL_RELAY_IMAGE_UPSCALE_VALIDATED_IMAGE || '', worker_sha256: env.AI_MODEL_RELAY_IMAGE_UPSCALE_VALIDATED_WORKER || '',
      cuda_verified: env.AI_MODEL_RELAY_IMAGE_UPSCALE_CUDA_VERIFIED === '1', integrity_verified: env.AI_MODEL_RELAY_IMAGE_UPSCALE_INTEGRITY_VERIFIED === '1',
      owner_binding_verified: env.AI_MODEL_RELAY_IMAGE_UPSCALE_OWNER_VERIFIED === '1', cancellation_verified: env.AI_MODEL_RELAY_IMAGE_UPSCALE_CANCELLATION_VERIFIED === '1' } };
}
function decodePayload(value) {
  try { if (typeof value !== 'string' || !value || value.length > 16384 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}
function createImageRoutes({ config = {}, jobManager, security, requirePairing, getDefaultModel = () => '', onChanged = () => {}, sandbox, candidateSandbox }, operator) {
  const migrations = Object.freeze(Object.fromEntries(Object.values(MIGRATABLE_MODELS)
    .filter(model => config.migrations?.[model]?.enabled === true)
    .map(model => [model, Object.freeze({ ...config.migrations[model] })])));
  const candidateMode = !operator && Object.keys(migrations).length > 0;
  const legacyWorker = sandbox || createUpscaleImageSandbox({ ...config, migrations: undefined });
  const candidateWorker = candidateSandbox || (sandbox || createUpscaleImageSandbox({ ...config, imageId: config.candidateImageId }));
  const enforced = operator ? operator.enabled : config.enforceSandbox === true || candidateMode;
  const cancellation = operator?.cancellation;
  const inputLimit = cancellation?.inputBytes || LIMITS.input_bytes;
  const submitPath = operator ? OPERATOR_IMAGE_UPSCALE_PATH : SUBMIT;
  const cancelPath = operator ? `${submitPath}/cancel` : CANCEL;
  const artifactPath = requestId => operator ? `${submitPath}/${encodeURIComponent(requestId)}/artifact` : `/v1/relay/jobs/${encodeURIComponent(requestId)}/artifact`;
  const operatorPath = value => value === submitPath || value.startsWith(`${submitPath}/`);
  const evidence = Object.freeze({ ...config.validationEvidence }), candidateEvidence = Object.freeze({ ...config.candidateEvidence });
  const imageId = config.imageId, candidateImageId = config.candidateImageId, enabled = config.enabled === true;
  const jobs = new Map(), operations = new Set(), uploads = new Set();
  const retentionMs = 15 * 60 * 1000, maximumArtifacts = 256 * 1024 ** 2;
  let closing = false, artifactBytes = 0, readers = 0, closePromise;
  function prune() {
    jobManager.pruneRecent();
    for (const [key, job] of jobs) if (job.finishedAt && (Date.now() - job.finishedAt >= retentionMs || !jobManager.recent.some(item => item.id === job.managerId))) {
      artifactBytes -= job.bytes?.length || 0; jobs.delete(key);
    }
  }
  // A quarantine from any coordinator blocks new GPU admission.
  const isGpuQuarantined = () => jobManager instanceof JobManager && [...jobManager.running.values()].some(job => job.quarantined === true || job.status === 'quarantined');
  function executionReady(worker = legacyWorker.availability(), sharedGpuQuarantined = isGpuQuarantined()) {
    return enforced && !closing && !sharedGpuQuarantined && jobManager instanceof JobManager && worker.execution_configured === true && !worker.quarantined;
  }
  function availability() {
    const worker = legacyWorker.availability(), candidateStatus = candidateMode ? candidateWorker.availability() : null;
    const sharedGpuQuarantined = isGpuQuarantined();
    const quarantinedJobs = [...jobs.values()].filter(job => job.status === 'quarantined').length;
    const modelVerified = model => migrations[model]?.cuda_verified === true && migrations[model]?.integrity_verified === true;
    const profiles = (worker.model_profiles || []).map(profile => candidateMode ? {
      ...profile, migration_enabled: Object.hasOwn(migrations, profile.model),
      image_verified: Object.hasOwn(migrations, profile.model) ? modelVerified(profile.model) : profile.image_verified,
      blocked_reason: Object.hasOwn(migrations, profile.model) ?
        (modelVerified(profile.model) ? '' : 'sandbox_model_evidence_required') : profile.blocked_reason,
    } : profile);
    const common = enabled && evidence.cuda_verified === true && evidence.integrity_verified === true &&
      evidence.owner_binding_verified === true && evidence.cancellation_verified === true;
    const legacyReady = config.enforceSandbox === true && executionReady(worker, sharedGpuQuarantined) && common &&
      imageId === IMAGE_ID && evidence.image_id === IMAGE_ID && evidence.worker_sha256 === WORKER_SHA256;
    const candidateReady = candidateMode && executionReady(candidateStatus, sharedGpuQuarantined) && common &&
      candidateImageId === CANDIDATE_IMAGE_ID && candidateEvidence.image_id === CANDIDATE_IMAGE_ID &&
      candidateEvidence.worker_sha256 === CANDIDATE_WORKER_SHA256;
    return { enabled, enforce_sandbox: enforced, connected: false,
      operational: legacyReady || (candidateReady && Object.keys(migrations).some(modelVerified)),
      legacy_operational: legacyReady, candidate_operational: candidateReady,
      image_id: IMAGE_ID, worker_sha256: WORKER_SHA256,
      ...(candidateMode ? { candidate_image_id: CANDIDATE_IMAGE_ID, candidate_worker_sha256: CANDIDATE_WORKER_SHA256 } : {}), model_profiles: profiles,
      // Retain the old field while making its scope explicit for consumers.
      host_fallback: false, host_fallback_scope: 'after_sandbox_admission', host_fallback_after_sandbox_admission: false,
      transition_host_for_unmigrated_models: true, unmigrated_models: Object.values(PROFILES).filter(profile => !profile.image_verified && !Object.hasOwn(migrations, profile.id)).map(profile => profile.id),
      gpu_memory_isolated: false, shared_gpu_quarantined: sharedGpuQuarantined, quarantined_jobs: quarantinedJobs, max_input_bytes: LIMITS.input_bytes,
      max_output_bytes: LIMITS.output_bytes, max_retained_artifact_bytes: maximumArtifacts, retention_ms: retentionMs };
  }
  const ready = model => {
    if (operator) return executionReady();
    const status = availability();
    return Object.hasOwn(migrations, model) ? status.candidate_operational &&
      migrations[model].cuda_verified === true && migrations[model].integrity_verified === true : status.legacy_operational;
  };
  const cleanupTimer = enforced && jobManager instanceof JobManager ? setInterval(prune, 60000) : null;
  cleanupTimer?.unref();
  async function read(req, limit) {
    let timer; const parts = []; let total = 0;
    uploads.add(req);
    try {
      const timeout = new Promise((resolve, reject) => { timer = setTimeout(() => { reject(Object.assign(new Error('upload_timeout'), { status: 408 })); req.destroy(); }, 10000); });
      const consume = (async () => {
        for await (const part of req) { total += part.length; if (total > limit) throw Object.assign(new Error('input_limit'), { status: 413 }); parts.push(part); }
        return Buffer.concat(parts);
      })();
      return await Promise.race([consume, timeout]);
    } finally { clearTimeout(timer); uploads.delete(req); }
  }
  async function inner(req, res, url) {
    const raw = String(req.url || '').split('?')[0];
    // Claim raw operator targets too, even if URL parsing normalizes a path
    // segment away and lands on an existing production route.
    if (operator) {
      const requestedPath = raw.replaceAll('\\', '/').replace(/^(?:https?:)?\/\/+[^/]+/i, '');
      if (!operatorPath(requestedPath) && !operatorPath(url.pathname)) return false;
    } else if (!enforced) return false;
    const artifactMatch = (operator ? OPERATOR_ARTIFACT : ARTIFACT).exec(url.pathname);
    const statusMatch = cancellation && OPERATOR_STATUS.exec(url.pathname);
    const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const imageMime = ['image/png', 'image/jpeg', 'image/webp'].includes(mime);
    let requestId = '';
    if (!operator && artifactMatch) { try { requestId = decodeURIComponent(artifactMatch[1]); } catch { return false; }
      if (![...jobs.values()].some(job => job.requestId === requestId)) return false;
    } else if (!operator && ![submitPath, cancelPath].includes(url.pathname)) return false;
    if (!operator && url.pathname === submitPath && !imageMime && String(req.headers.prefer || '').split(',').some(value => value.trim().toLowerCase() === 'respond-async')) return false;
    let origin = '';
    const send = (status, body, extra = {}) => { if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}), ...extra }); res.end(JSON.stringify(body)); };
    const fail = (status, code, category = 'validation') => send(status, { success: false, category, code });
    res.setHeader('Connection', 'close');
    if (operator && !enforced) { fail(404, 'local_upscale_operator_test_not_found'); return true; }
    if (url.search || raw !== url.pathname || raw.includes('\\')) { fail(400, 'local_upscale_request_invalid'); return true; }
    if (operator ? !security.isLocalAddress?.(req) : security.isLocalAddress && !security.isLocalAddress(req)) { fail(403, 'origin_not_paired'); return true; }
    if (operator && (req.headers.origin !== operator.origin || !operator.currentPairing())) { fail(403, 'origin_not_paired'); return true; }
    if (operator && !artifactMatch && !statusMatch && ![submitPath, cancelPath].includes(url.pathname)) { fail(404, 'local_upscale_operator_test_not_found'); return true; }
    if (req.method === 'OPTIONS') {
      origin = security.normalizeOrigin(req.headers.origin || '');
      if (!origin || origin !== req.headers.origin || !security.getPairing(origin)) { origin = ''; fail(403, 'origin_not_paired'); return true; }
      res.writeHead(204, { 'Access-Control-Allow-Origin': origin, Vary: 'Origin', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Alorbach-Bridge-Token, X-Alorbach-Request-Id, X-Alorbach-Job-Token, X-Alorbach-Request-Hash, X-Alorbach-Upscale-Payload, Prefer', 'Access-Control-Allow-Private-Network': 'true', 'Cache-Control': 'no-store' }); res.end(); return true;
    }
    const token = req.headers['x-alorbach-bridge-token'];
    if (typeof token !== 'string' || !token || token.length > 4096 || token.trim() !== token || (operator && !operator.matchesToken(token))) { fail(403, 'origin_not_paired'); return true; }
    origin = requirePairing(req, res, security); if (!origin) return true;
    if (origin !== req.headers.origin || security.normalizeOrigin(origin) !== origin) { fail(403, 'origin_not_paired'); return true; }
    const ownerHash = sha(token), owner = { origin, ownerHash }, keyFor = value => `${origin}\n${ownerHash}\n${value}`;
    prune();
    if (statusMatch) {
      if (req.method !== 'GET') { fail(405, 'method_not_allowed'); return true; }
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) { fail(400, 'local_upscale_request_invalid'); return true; }
      try { requestId = decodeURIComponent(statusMatch[1]); } catch { fail(400, 'local_upscale_request_invalid'); return true; }
      const job = jobs.get(keyFor(requestId));
      if (!job || closing) { fail(404, 'local_upscale_job_not_found'); return true; }
      const state = job.status || jobManager.running.get(job.managerId)?.status || 'queued';
      send(200, { success: true, request_id: requestId, local_job_id: job.managerId, status: state,
        inference_phase: job.inferencePhase || 'waiting', worker_sha256: cancellation.workerSha256,
        termination_confirmed: job.terminationConfirmed === true });
      return true;
    }
    if (artifactMatch) {
      if (operator) { try { requestId = decodeURIComponent(artifactMatch[1]); } catch { fail(400, 'local_upscale_request_invalid'); return true; } }
      const job = jobs.get(keyFor(requestId));
      if (!job?.bytes || closing) { fail(404, 'local_upscale_artifact_not_found'); return true; }
      if (req.method !== 'GET') { fail(405, 'method_not_allowed'); return true; }
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) { fail(400, 'local_upscale_request_invalid'); return true; }
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': job.bytes.length, 'Content-Disposition': 'inline; filename="upscaled.png"', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': origin, Vary: 'Origin' });
      res.end(job.bytes); return true;
    }
    if (req.method !== 'POST') { fail(405, 'method_not_allowed'); return true; }
    if (readers >= 2) { fail(429, 'local_upscale_admission_full'); return true; }
    if (url.pathname === cancelPath) {
      readers++;
      try { const body = JSON.parse((await read(req, 16384)).toString('utf8'));
        if (operator && !operator.currentPairing()) { fail(403, 'origin_not_paired'); return true; }
        const cancelledRequestId = typeof body?.request_id === 'string' ? body.request_id.trim() : '';
        const job = jobs.get(keyFor(cancelledRequestId));
        const requireBarrier = cancellation && body?.require_cuda_forward_barrier === true;
        if (requireBarrier && job && (job.inferencePhase !== CANCELLATION_PAUSED_PHASE ||
            jobManager.running.get(job.managerId)?.status !== 'running')) {
          fail(409, 'local_upscale_cuda_forward_barrier_not_observed'); return true;
        }
        // Legacy jobs have no ownerHash. The existing manager method explicitly
        // excludes every token-bound sandbox job and retains legacy Origin checks.
        const cancelled = job ? !job.finishedAt && jobManager.cancelOwned(job.managerId, owner) :
          !operator && !!cancelledRequestId && jobManager.cancelByRequestId(cancelledRequestId, 'upscale', origin, 'local-upscale');
        if (!cancelled) fail(404, 'local_upscale_job_not_found');
        else {
          if (requireBarrier) job.cancelledAtForwardBarrier = true;
          onChanged(); send(200, { success: true, request_id: cancelledRequestId, status: 'cancelling',
            ...(requireBarrier ? { local_job_id: job.managerId, cuda_forward_barrier_observed: true, worker_sha256: cancellation.workerSha256 } : {}) });
        }
      } catch (error) { fail(error.status || 400, 'local_upscale_request_invalid'); }
      finally { readers--; }
      return true;
    }
    requestId = String(req.headers['x-alorbach-request-id'] || '').trim();
    const jobToken = String(req.headers['x-alorbach-job-token'] || '').trim(), requestHash = String(req.headers['x-alorbach-request-hash'] || '').trim();
    const payload = decodePayload(req.headers['x-alorbach-upscale-payload']);
    if (!requestId || requestId.length > 256 || /[\x00-\x1f\x7f]/.test(requestId) || (operator && (requestId === '.' || requestId === '..')) || !jobToken || !requestHash || !payload || !imageMime) { fail(400, 'local_upscale_signed_headers_invalid'); return true; }
    const requestedProvider = payload.provider || payload.backend || '';
    if (operator && (typeof requestedProvider !== 'string' || typeof payload.model !== 'string' || !['number', 'string'].includes(typeof payload.scale))) { fail(400, 'local_upscale_contract_invalid'); return true; }
    const provider = String(requestedProvider).trim();
    let model = String(payload.model || '').trim();
    if (!model && !operator) model = Number(payload.scale) === 4 && (!provider || provider === 'local-upscale') ? MODELS[4] : (!provider ? String(getDefaultModel() || '') : '');
    if (provider && provider !== 'local-upscale') { fail(503, 'local_upscale_sandbox_model_unavailable', 'configuration'); return true; }
    const profile = Object.hasOwn(PROFILES, model) ? PROFILES[model] : undefined;
    const admission = () => operator ? (operator.allowsModel(model) ? 'sandbox' : 'unavailable') :
      Object.hasOwn(migrations, model) ? (profile?.academic_only && !hasRestrictedUseAcknowledgement(model, savedRestrictedUseAcknowledgement(model)) ? 'acknowledgement_required' : 'sandbox') : config.enforceSandbox === true ?
        imageModelAdmission(profile, profile?.academic_only ? savedRestrictedUseAcknowledgement(model) : null) : 'legacy';
    if (admission() === 'legacy') return false;
    if (admission() === 'acknowledgement_required') { fail(403, 'local_upscale_restriction_acknowledgement_required', 'configuration'); return true; }
    if (admission() !== 'sandbox') { fail(503, 'local_upscale_sandbox_model_unavailable', 'configuration'); return true; }
    if (!ready(model)) { fail(503, 'local_upscale_sandbox_unavailable', 'configuration'); return true; }
    const active = [...jobs.values()].filter(job => !job.finishedAt);
    if (!jobs.has(keyFor(requestId)) && (jobs.size >= 128 || active.length >= 8 || active.filter(job => job.ownerHash === ownerHash && job.origin === origin).length >= 2)) { fail(429, 'local_upscale_queue_full'); return true; }
    const contentLength = req.headers['content-length'];
    if (contentLength !== undefined && (!/^\d+$/.test(contentLength) || Number(contentLength) > inputLimit)) { fail(413, 'local_upscale_input_limit'); return true; }
    if (cancellation && (mime !== 'image/png' || (contentLength !== undefined && Number(contentLength) !== inputLimit))) { fail(400, 'local_upscale_cancellation_fixture_invalid'); return true; }
    readers++; let bytes;
    try { bytes = await read(req, inputLimit); }
    catch (error) { fail(error.status || 400, 'local_upscale_input_invalid'); return true; }
    finally { readers--; }
    if (closing || res.destroyed) return true;
    if (operator && !operator.currentPairing()) { fail(403, 'origin_not_paired'); return true; }
    const executionPayload = { ...payload, model, source_bytes: bytes, source_mime_type: mime };
    const settings = validateImageUpscalePayload(executionPayload);
    if (!settings) { fail(400, 'local_upscale_contract_invalid'); return true; }
    if (cancellation && !cancellation.matchesFixture(settings, bytes)) { fail(400, 'local_upscale_cancellation_fixture_invalid'); return true; }
    if (payload.source_checksum !== undefined && payload.source_checksum !== sha(bytes)) { fail(400, 'local_upscale_source_checksum_mismatch'); return true; }
    const key = keyFor(requestId), fingerprint = crypto.createHash('sha256').update(JSON.stringify({ payload, model, mime, jobToken, requestHash })).update(bytes).digest('hex');
    let job = jobs.get(key);
    if (job) {
      if (job.fingerprint !== fingerprint) { fail(409, 'local_upscale_request_conflict'); return true; }
    } else {
      if (admission() !== 'sandbox') { fail(403, 'local_upscale_restriction_acknowledgement_required', 'configuration'); return true; }
      // A different GPU worker may have entered quarantine while this binary
      // upload was in flight. Recheck the common manager immediately before
      // admission; never strand a new synchronous request behind quarantine.
      if (!ready(model)) { fail(503, 'local_upscale_sandbox_unavailable', 'configuration'); return true; }
      // Admission may have changed while either of the two bounded uploads was
      // being read. Recheck synchronously before creating the manager job.
      const current = [...jobs.values()].filter(item => !item.finishedAt);
      if (jobs.size >= 128 || current.length >= 8 || current.filter(item => item.ownerHash === ownerHash && item.origin === origin).length >= 2) { fail(429, 'local_upscale_queue_full'); return true; }
      job = { requestId, fingerprint, origin, ownerHash, finishedAt: 0 }; jobs.set(key, job);
      const admitted = jobManager.enqueue({ requestId, origin, ownerHash, type: 'upscale', provider: 'local-upscale', providerLabel: operator ? 'Operator Image Upscale Test' : 'Sandbox CUDA Upscale', resource: 'gpu', model }, async session => {
        const observer = cancellation ? { onInferencePhase: value => { job.inferencePhase = value; } } : undefined;
        const worker = !operator && Object.hasOwn(migrations, model) ? candidateWorker : legacyWorker;
        const result = await worker.run(executionPayload, session, observer);
        if (result?.success && result.termination_confirmed === true && result.artifact?.mime_type === 'image/png' && Buffer.isBuffer(result.artifact.bytes) && result.artifact.bytes.length <= LIMITS.output_bytes) {
          if (operator && !operator.currentPairing()) return { success: false, category: 'configuration', code: 'local_upscale_operator_pairing_required', termination_confirmed: true };
          prune();
          if (artifactBytes + result.artifact.bytes.length > maximumArtifacts) return { success: false, category: 'configuration', code: 'local_upscale_artifact_quota', termination_confirmed: true };
          job.bytes = result.artifact.bytes; artifactBytes += job.bytes.length;
        }
        const { artifact, attach_cli_signal_request_accepted, ...safe } = result || {};
        if (cancellation && attach_cli_signal_request_accepted === true) job.attachCliSignalRequestAccepted = true;
        // Bytes stay in the token-bound adapter, not the legacy origin-only
        // JobManager artifact getter. Preserve only safe metadata in the manager.
        return safe;
      });
      job.managerId = admitted.id;
      job.settled = admitted.promise.then(result => {
        job.result = result;
        job.terminationConfirmed = result.termination_confirmed === true;
        job.status = result.quarantined || !job.terminationConfirmed ? 'quarantined' : result.category === 'cancelled' ? 'cancelled' : result.success ? 'completed' : 'failed';
        // Quarantine is a held reservation, not a completed/expirable job.
        // Preserve its owner and manager binding until supervised recovery.
        if (job.status !== 'quarantined') job.finishedAt = Date.now();
        if (!result.success && job.bytes) { artifactBytes -= job.bytes.length; delete job.bytes; }
        onChanged(); return result;
      }, () => {
        job.status = 'quarantined'; job.terminationConfirmed = false;
        job.result = { success: false, category: 'configuration', code: 'local_upscale_failed', termination_confirmed: false };
        onChanged(); return job.result;
      });
    }
    const disconnect = () => { if (!res.writableEnded && !job.finishedAt) jobManager.cancelOwned(job.managerId, owner); };
    res.once('close', disconnect);
    try {
      const result = await job.settled;
      if (!result.success) {
        const status = result.category === 'cancelled' ? 409 : result.category === 'timeout' ? 504 : result.category === 'validation' ? 400 : 503;
        send(status, job.cancelledAtForwardBarrier && job.attachCliSignalRequestAccepted && status === 409 ? {
          ...result, request_id: requestId, local_job_id: job.managerId, cuda_forward_barrier_observed: true,
          attach_cli_signal_request_accepted: true, worker_sha256: cancellation.workerSha256,
        } : result);
      }
      else if (!job.bytes || !result.response?.output) fail(500, 'local_upscale_manifest_invalid');
      else if (operator && !operator.currentPairing()) fail(403, 'origin_not_paired');
      else send(200, { ...result, request_id: requestId, gateway_completion: { job_token: jobToken, request_hash: requestHash, result: result.response }, artifact_url: artifactPath(requestId) });
    } finally { res.off('close', disconnect); }
    return true;
  }
  return { availability,
    handle(req, res, url) { const operation = inner(req, res, url); operations.add(operation); operation.then(() => operations.delete(operation), () => operations.delete(operation)); return operation; },
    close() { if (closePromise) return closePromise; closing = true; clearInterval(cleanupTimer);
      for (const req of uploads) req.destroy();
      for (const job of jobs.values()) if (!job.finishedAt) jobManager.cancelOwned(job.managerId, { origin: job.origin, ownerHash: job.ownerHash });
      closePromise = Promise.allSettled([...operations, ...[...jobs.values()].map(job => job.settled).filter(Boolean)]).then(() => {
        const ownJobs = [...jobs.values()];
        const uncertain = ownJobs.some(job => job.status === 'quarantined' || job.terminationConfirmed !== true || jobManager.running.get(job.managerId)?.quarantined === true);
        if (uncertain) throw Object.assign(new Error('Image upscale worker termination is unconfirmed; supervised recovery required.'), { code: 'IMAGE_UPSCALE_SHUTDOWN_UNCONFIRMED', termination_confirmed: false });
        jobs.clear(); artifactBytes = 0;
      }); return closePromise;
    },
  };
}

function createUpscaleImageRoutes(options) {
  return createImageRoutes(options);
}

function createOperatorImageUpscaleRoutes({ config = {}, ...options }, dependencies) {
  const operator = createOperatorImageUpscaleContext(config, options.security, dependencies);
  const { handle, close } = createImageRoutes({ ...options, sandbox: operator.sandbox }, operator);
  return { handle, close };
}

module.exports = { createUpscaleImageRoutes, createOperatorImageUpscaleRoutes, imageUpscaleConfigFromEnv, decodePayload };

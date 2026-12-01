'use strict';

const crypto = require('crypto');
const { Readable, PassThrough, Transform } = require('stream');
const { once } = require('events');
const { pipeline, finished } = require('stream/promises');
const { RenderArtifactStore } = require('./render-artifact-store');
const { RenderStorageBudget } = require('./render-storage-budget');
const { BLENDER_STORAGE_BOUNDS } = require('./relay-settings');
const { createUpscaleVideoSandbox, validateUpscalePayload, MAX_INPUT_BYTES, MAX_OUTPUT_BYTES, EXPERIMENT_IMAGE } = require('./upscale-video-sandbox');
const { OPERATOR_VIDEO_PREFIX, OPERATOR_VIDEO_TOKEN_HASH_ENV, OPERATOR_VIDEO_FAULTS_ENV, OPERATOR_VIDEO_BARRIER_ENV,
  VIDEO_FAULT_CASES, VIDEO_BARRIER_CASES, VIDEO_BARRIER_PAUSED, VIDEO_BARRIER_WORKER_SHA256, VIDEO_BARRIER_TIMEOUT_MS,
  VIDEO_OOM_CASE, VIDEO_OOM_SPEC, VIDEO_OOM_WORKER_SHA256,
  operatorVideoTokenMatches, identifyVideoAcceptanceFixture, readVideoAcceptanceFixture } = require('./upscale-video-operator-acceptance');
const PREFIX = '/v1/relay/jobs/render/upscale';
const ITEM = /^\/([0-9a-f-]{36})(?:\/(cancel|artifacts\/result))?$/;
const MAX_BODY = 16384;
const TTL = 24 * 60 * 60 * 1000;
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const failure = (code, confirmed = true) => ({ success: false, code, termination_confirmed: confirmed });

function upscaleConfigFromEnv(env = process.env) {
  return { enabled: env.AI_MODEL_RELAY_UPSCALE_SANDBOX_ENABLED === '1',
    dockerExecutable: env.AI_MODEL_RELAY_UPSCALE_DOCKER || '', imageId: env.AI_MODEL_RELAY_UPSCALE_IMAGE || '',
    timeoutMs: env.AI_MODEL_RELAY_UPSCALE_TIMEOUT_MS === undefined ? 240000 : Number(env.AI_MODEL_RELAY_UPSCALE_TIMEOUT_MS),
    artifactRoot: env.AI_MODEL_RELAY_UPSCALE_ARTIFACT_ROOT,
    artifactPrivateRootConfirmed: env.AI_MODEL_RELAY_UPSCALE_ARTIFACT_PRIVATE_ROOT_CONFIRMED === '1',
    operatorVideoTokenHash: env[OPERATOR_VIDEO_TOKEN_HASH_ENV],
    operatorFaultAcceptance: env[OPERATOR_VIDEO_FAULTS_ENV] === '1',
    operatorVideoLifecycleAcceptance: env[OPERATOR_VIDEO_BARRIER_ENV] === '1',
    validationEvidence: { image_id: env.AI_MODEL_RELAY_UPSCALE_VALIDATED_IMAGE || '',
      cuda_upscale_verified: env.AI_MODEL_RELAY_UPSCALE_CUDA_VERIFIED === '1',
      independent_video_verifier_verified: env.AI_MODEL_RELAY_UPSCALE_VERIFIER_VERIFIED === '1',
      cancellation_removal_verified: env.AI_MODEL_RELAY_UPSCALE_CANCELLATION_VERIFIED === '1',
      hostile_input_limits_verified: env.AI_MODEL_RELAY_UPSCALE_HOSTILE_INPUT_VERIFIED === '1' } };
}

// These dependencies are server-owned capabilities, never HTTP payload fields.
// Two separate instances are intentional: the GPU producer and CPU verifier run
// concurrently, each with its own container/termination accounting.
function createUpscaleRoutes({ config = {}, jobManager, security, requirePairing, uploads, storageBudget,
  getStorageSettings = () => ({ retention_ms: config.retentionMs ?? TTL }),
  sandbox = createUpscaleVideoSandbox(config), verifier = createUpscaleVideoSandbox(config) }) {
  const jobs = new Map(), keys = new Map(), downloads = new Set();
  const configuredImageId = config.imageId;
  const operatorVideoTokenHash = config.operatorVideoTokenHash;
  const operatorFaultAcceptance = config.operatorFaultAcceptance === true;
  const operatorLifecycleAcceptance = operatorFaultAcceptance && config.operatorVideoLifecycleAcceptance === true;
  const downloadIdleTimeoutMs = config.downloadIdleTimeoutMs ?? 30000;
  if (!Number.isSafeInteger(downloadIdleTimeoutMs) || downloadIdleTimeoutMs < 10 || downloadIdleTimeoutMs > 120000) throw new Error('Invalid Upscale download idle timeout');
  let closing = false, storageFault = false, readers = 0, storePromise, cleanupTimer, cleanupPending = false, closePromise;
  function currentRetentionMs() {
    const bound = BLENDER_STORAGE_BOUNDS.retention_ms;
    try { const value = getStorageSettings()?.retention_ms; return Number.isSafeInteger(value) && value >= bound.min && value <= bound.max && (value - bound.min) % bound.step === 0 ? value : null; }
    catch { return null; }
  }
  function executionAvailability() {
    const upscale = sandbox.availability(), verify = verifier.availability();
    const pinnedImage = config.imageId === configuredImageId && config.imageId === EXPERIMENT_IMAGE;
    const sharedLedger = storageBudget instanceof RenderStorageBudget && typeof storageBudget.initializer === 'function';
    const storage = sharedLedger && !!uploads?.pin && !!config.artifactRoot && config.artifactPrivateRootConfirmed === true;
    const retention = currentRetentionMs();
    const verifierConfigured = verify.content_verification_available === true;
    const ready = config.enabled === true && pinnedImage && storage && retention !== null && !closing && !storageFault &&
      upscale.execution_configured === true && verifierConfigured && !upscale.quarantined && !verify.quarantined;
    return { pinnedImage, storage, retention, verifierConfigured, ready };
  }
  function availability() {
    const { pinnedImage, storage, retention, verifierConfigured, ready } = executionAvailability();
    const evidence = config.validationEvidence;
    const validated = pinnedImage && evidence?.image_id === config.imageId && evidence.cuda_upscale_verified === true &&
      evidence.independent_video_verifier_verified === true && evidence.cancellation_removal_verified === true && evidence.hostile_input_limits_verified === true;
    return { enabled: config.enabled === true, operational: validated && ready,
    image_validation_evidence_matches: validated, content_verification_available: verifierConfigured,
    process_local_only: true, storage_configured: storage, max_input_bytes: MAX_INPUT_BYTES, max_output_bytes: MAX_OUTPUT_BYTES,
    gpu_memory_isolated: false, real_container_validated: validated, retention_ms: retention };
  }
  function prune() {
    for (const [id, job] of jobs) if (job.finishedAt && Date.now() >= job.expiresAt) { jobs.delete(id); keys.delete(job.key); }
  }
  function artifactStore() {
    if (!config.artifactRoot || config.artifactPrivateRootConfirmed !== true) throw new Error('Private artifact root required');
    if (!storePromise) storePromise = RenderArtifactStore.open({ root: config.artifactRoot, privateRootConfirmed: true, storageBudget,
      maxWorkspaceBytes: MAX_OUTPUT_BYTES + MAX_BODY, getTtlMs: currentRetentionMs, artifactTtlMs: TTL, workspaceTtlMs: TTL }).then(store => {
      cleanupTimer = setInterval(() => {
        if (closing || cleanupPending) return;
        cleanupPending = true; prune();
        store.cleanup().catch(() => { storageFault = true; }).finally(() => { cleanupPending = false; });
      }, 60000); cleanupTimer.unref(); return store;
    });
    return storePromise;
  }
  function manifest(job) {
    const active = jobManager.running.get(job.managerId) || jobManager.queue.find(item => item.id === job.managerId);
    return { id: job.id, request_id: job.requestId, status: active?.status || job.status,
      status_url: `${job.prefix}/${job.id}`, cancel_url: `${job.prefix}/${job.id}/cancel`,
      ...(job.operatorFixture ? { acceptance_only: true, serving_evidence: false, fixture: job.operatorFixture.name,
        image_id: configuredImageId, content_verified: Boolean(job.artifact) } : {}),
      ...(job.faultCase ? { acceptance_case: job.faultCase, acceptance_observations: { ...job.observations } } : {}),
      ...(job.acceptanceWorkerSha256 ? { acceptance_worker_sha256: job.acceptanceWorkerSha256,
        ...(active?.status === 'running' && job.barrierActive ? { inference_phase: VIDEO_BARRIER_PAUSED } : {}) } : {}),
      ...(job.code ? { code: job.code } : {}), ...(job.terminationConfirmed !== undefined ? { termination_confirmed: job.terminationConfirmed } : {}),
      artifacts: job.artifact ? [{ index: 'result', mime_type: 'video/x-matroska', size_bytes: job.artifact.sizeBytes, sha256: job.artifact.sha256, url: `${job.prefix}/${job.id}/artifacts/result` }] : [] };
  }
  async function execute(job, settings, pinned, store, session) {
    let request, worker, source, verifySource, input, encoding, checked, publishing, verifiedStream;
    const output = new PassThrough({ highWaterMark: 65536 }), verifyInput = new PassThrough({ highWaterMark: 65536 });
    output.on('error', () => {}); verifyInput.on('error', () => {});
    const controller = new AbortController(), abort = () => controller.abort();
    session.signal?.addEventListener('abort', abort, { once: true }); if (session.signal?.aborted) abort();
    let encodeResult, verifyResult, attempted = false, verifierAttempted = false, result;
    try {
      // Rehash the actual pinned bytes before any decoder can see them. Both
      // workers consume the same verified snapshot, capped by the fixture size.
      const fixtureBytes = job.operatorFixture ? await readVideoAcceptanceFixture(pinned, job.operatorFixture, controller.signal) : undefined;
      const openSource = fixtureBytes ? () => Readable.from([fixtureBytes]) : () => pinned.open();
      if (controller.signal.aborted) throw new Error('cancelled');
      await store.cleanup();
      const control = Buffer.from(JSON.stringify(settings));
      const reservation = await store.reserve({ owner: sha(job.ownerKey), jobId: job.id,
        inputs: [{ sizeBytes: control.length, sha256: sha(control) }], maxOutputBytes: MAX_OUTPUT_BYTES, retentionMs: job.retentionMs });
      request = { id: reservation.id, owner: sha(job.ownerKey), jobId: job.id }; job.storageRequest = request;
      await store.writeInput(request, 0, Readable.from([control]));
      worker = await store.acquireWorker(request);
      source = await openSource();
      let count = 0;
      input = source.pipe(new Transform({ transform(bytes, enc, cb) {
        count += bytes.length; cb(count > pinned.sizeBytes ? new Error('input_limit') : null, bytes);
      }, flush(cb) { cb(count === pinned.sizeBytes ? null : new Error('input_size_mismatch')); } }));
      input.on('error', () => {});
      source.on('error', error => input.destroy(error));
      const sourceClosed = source.closed ? Promise.resolve() : once(source, 'close');
      const inputConsumed = Promise.all([sourceClosed, finished(input, { cleanup: true })]);
      const workerSession = { ...session, signal: controller.signal,
        ...(job.barrierCase ? { videoBarrier: { testCase: job.faultCase, onPhase(paused) {
          job.barrierActive = paused;
          if (paused) job.observations.cuda_forward_barrier_observed = true;
        } } } : {}), ...(job.allocatorOom ? { videoAllocatorOom: VIDEO_OOM_CASE } : {}) };
      attempted = true;
      encoding = Promise.resolve().then(() => sandbox.runStream(settings, workerSession, input, output))
        .catch(() => failure('upscale_termination_unconfirmed', false)).then(value => {
          encodeResult = value;
          if (value?.success && value.termination_confirmed === true) output.end(); else output.destroy(new Error('upscale_failed'));
          return value;
        });
      // Wait until CUDA consumes the source completely before reopening it. The
      // public lease allows exactly one reader and acceptance uses one snapshot.
      await Promise.race([inputConsumed, encoding.then(() => {
        if (!source.closed || !input.readableEnded) throw new Error('source_incomplete');
      })]);
      if (!input.readableEnded || controller.signal.aborted) throw new Error('source_incomplete');
      if (job.acceptanceWorkerSha256) {
        // Instrumented failure cases never start the verifier or writer.
        await encoding;
        throw new Error('acceptance_worker_stopped');
      }
      verifySource = await openSource();
      verifierAttempted = true;
      checked = Promise.resolve().then(() => verifier.verifyVideo(settings, verifySource, verifyInput, controller.signal, pinned.sizeBytes))
        .catch(() => failure('upscale_verifier_termination_unconfirmed', false)).then(value => {
          verifyResult = value;
          if (!value?.success || value.content_verified !== true || value.termination_confirmed !== true) verifyInput.destroy(new Error('verification_failed'));
          return value;
        });
      // The verifier sees exactly the bytes yielded to the pending store write.
      // EOF is withheld from the store until both independent workers confirm
      // exit and the verifier confirms full video decoding. No raw host spool.
      verifiedStream = Readable.from((async function* () {
        let size = 0;
        try {
          for await (const chunk of output) {
            size += chunk.length;
            if (size > MAX_OUTPUT_BYTES || verifyInput.destroyed) throw new Error('output_invalid');
            if (!verifyInput.write(chunk)) await Promise.race([once(verifyInput, 'drain'), checked.then(() => { throw new Error('verifier_ended_early'); })]);
            yield chunk;
          }
          verifyInput.end();
          const [encoded, verified] = await Promise.all([encoding, checked]);
          if (!size || encoded?.success !== true || encoded.termination_confirmed !== true || encoded.size_bytes !== size ||
              verified?.success !== true || verified.content_verified !== true || verified.termination_confirmed !== true ||
              !verifyInput.readableEnded || !verifyInput.writableFinished || controller.signal.aborted) throw new Error('output_unverified');
        } catch (error) { controller.abort(); output.destroy(); verifyInput.destroy(); throw error; }
      })(), { objectMode: false });
      publishing = store.publishOutput(request, worker, { stream: verifiedStream });
      const published = await publishing;
      if (controller.signal.aborted) throw new Error('cancelled');
      job.pendingArtifact = { request, expiresAt: published.expiresAt, ...published.output };
      result = { success: true, content_verified: true, publication_approved: !job.operatorFixture, termination_confirmed: true };
    } catch (error) {
      controller.abort(); output.destroy(); verifyInput.destroy(); input?.destroy(); source?.destroy(); verifiedStream?.destroy();
      await Promise.all([encoding, checked, publishing].filter(Boolean).map(promise => promise.catch(() => {})));
      const confirmed = (!attempted || encodeResult?.termination_confirmed === true) && (!verifierAttempted || verifyResult?.termination_confirmed === true);
      if (!confirmed) result = failure('upscale_termination_unconfirmed', false);
      else if (session.signal?.aborted) result = failure('upscale_cancelled');
      else if (error.code === 'LIMIT_EXCEEDED') result = failure('upscale_artifact_quota');
      else if (job.barrierCase) result = failure(encodeResult?.barrier_stop === 'barrier_timeout' ? 'upscale_timeout' : 'upscale_acceptance_barrier_unverified');
      else if (job.allocatorOom) result = failure(encodeResult?.code === 'upscale_cuda_allocator_oom' ? encodeResult.code : 'upscale_acceptance_oom_unverified');
      else result = failure('upscale_artifact_invalid');
    } finally {
      output.destroy(); verifyInput.destroy(); source?.destroy(); verifySource?.destroy(); input?.destroy(); verifiedStream?.destroy();
      session.signal?.removeEventListener('abort', abort);
      if (job.faultCase) {
        job.observations.producer_cleanup_confirmed = attempted ? encodeResult?.termination_confirmed === true : null;
        job.observations.verifier_cleanup_confirmed = verifierAttempted ? verifyResult?.termination_confirmed === true : null;
      }
      if (job.barrierCase) {
        job.barrierActive = false;
        if (encodeResult?.termination_confirmed === true && job.observations.cuda_forward_barrier_observed &&
            ['cancelled', 'barrier_timeout'].includes(encodeResult.barrier_stop)) {
          job.observations.stop_at_cuda_forward_barrier = encodeResult.barrier_stop;
        }
      }
      if (worker && result?.termination_confirmed === true) {
        try { await store.releaseWorker(request, worker); }
        catch { storageFault = true; result = failure('upscale_storage_cleanup_unconfirmed', false); delete job.pendingArtifact; }
      }
    }
    return result;
  }
  async function handle(req, res, url) {
    const originalRaw = String(req.url || '').split('?')[0];
    const preferred = originalRaw === '/v1/relay/jobs/upscale' && req.method === 'POST' && String(req.headers.prefer || '').split(',').some(value => value.trim().toLowerCase() === 'respond-async');
    const raw = preferred ? PREFIX : originalRaw;
    if (preferred) url = new URL(PREFIX + url.search, 'http://localhost');
    const matches = prefix => raw === prefix || raw.startsWith(`${prefix}/`) || url.pathname === prefix || url.pathname.startsWith(`${prefix}/`);
    const operator = matches(OPERATOR_VIDEO_PREFIX);
    if (!operator && !matches(PREFIX)) return false;
    const prefix = operator ? OPERATOR_VIDEO_PREFIX : PREFIX;
    let origin = '';
    const send = (status, body, extra = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}), ...extra }); res.end(status === 204 ? undefined : JSON.stringify(body)); };
    const fail = (status, code) => send(status, { success: false, code });
    res.setHeader('Connection', 'close');
    if (operator && (req.method === 'OPTIONS' || !operatorVideoTokenMatches(req, operatorVideoTokenHash))) { fail(404, 'upscale_job_not_found'); return true; }
    if (url.search || raw !== url.pathname || raw.includes('%') || raw.includes('\\')) { fail(400, 'upscale_request_invalid'); return true; }
    if (req.method === 'OPTIONS') {
      origin = security.normalizeOrigin(req.headers.origin || '');
      if (!origin || origin !== req.headers.origin || !security.getPairing(origin)) { origin = ''; fail(403, 'origin_not_paired'); return true; }
      send(204, {}, { 'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Alorbach-Bridge-Token, Prefer', 'Access-Control-Allow-Private-Network': 'true' }); return true;
    }
    const token = req.headers['x-alorbach-bridge-token'];
    if (typeof token !== 'string' || !token || token.length > 4096 || token.trim() !== token) { fail(403, 'origin_not_paired'); return true; }
    origin = requirePairing(req, res, security); if (!origin) return true;
    if (origin !== req.headers.origin) { fail(403, 'origin_not_paired'); return true; }
    if (operator && raw === prefix && req.method === 'GET') {
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) { fail(400, 'upscale_request_invalid'); return true; }
      const ready = executionAvailability().ready;
      send(200, { success: true, serving_evidence: false, fault_acceptance: operatorFaultAcceptance && ready, image_id: configuredImageId,
        ...(operatorLifecycleAcceptance && ready ? { lifecycle_acceptance: true,
          lifecycle_worker_sha256: VIDEO_BARRIER_WORKER_SHA256, lifecycle_timeout_ms: VIDEO_BARRIER_TIMEOUT_MS,
          allocator_oom_worker_sha256: VIDEO_OOM_WORKER_SHA256 } : {}) });
      return true;
    }
    const ownerHash = sha(token), ownerKey = `${origin}\n${ownerHash}`;
    prune();
    const legacyCancel = !operator && raw === `${PREFIX}/cancel`;
    if (raw !== prefix && !legacyCancel) {
      const match = ITEM.exec(raw.slice(prefix.length)), job = match && jobs.get(match[1]);
      if (!job || job.prefix !== prefix || job.ownerKey !== ownerKey) { fail(404, 'upscale_job_not_found'); return true; }
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) { fail(400, 'upscale_request_invalid'); return true; }
      if (!match[2] && req.method === 'GET') send(200, { success: true, job: manifest(job), retention_ms: job.retentionMs });
      else if ((!match[2] && req.method === 'DELETE') || (match[2] === 'cancel' && req.method === 'POST')) await cancel(job);
      else if (match[2] === 'artifacts/result' && req.method === 'GET') {
        if (closing || storageFault) { fail(503, 'sandbox_backend_unavailable'); return true; }
        // Register the whole operation BEFORE opening storage: shutdown must
        // also account for readers whose asynchronous acquisition is pending.
        let stream;
        let downloadDone;
        const download = { cancelled: false, done: new Promise(resolve => { downloadDone = resolve; }), abort() {
          this.cancelled = true; stream?.destroy(); res.destroy();
        } };
        downloads.add(download);
        const onDisconnect = () => download.abort();
        res.once('close', onDisconnect);
        res.setTimeout(downloadIdleTimeoutMs, onDisconnect);
        try {
          if (!job.artifact) { fail(404, 'upscale_artifact_not_found'); return true; }
          stream = await (await artifactStore()).openArtifactStream(job.artifact.request);
          if (closing || storageFault || download.cancelled || res.destroyed) throw new Error('download_unavailable');
          res.writeHead(200, { 'Content-Type': 'video/x-matroska', 'Content-Length': job.artifact.sizeBytes, 'Content-Disposition': 'attachment; filename="upscaled.mkv"', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': origin, Vary: 'Origin' });
          await pipeline(stream, res);
        } catch { if (res.headersSent || res.destroyed) res.destroy(); else if (closing || storageFault) fail(503, 'sandbox_backend_unavailable'); else fail(404, 'upscale_artifact_not_found'); }
        finally {
          res.off('close', onDisconnect); res.off('timeout', onDisconnect); res.setTimeout(0);
          if (stream && !stream.closed) { const closed = once(stream, 'close').catch(() => {}); stream.destroy(); await closed; }
          downloads.delete(download); downloadDone();
        }
      } else fail(405, 'method_not_allowed');
      return true;
    }
    if (req.method !== 'POST') { fail(405, 'method_not_allowed'); return true; }
    // Resolve authenticated idempotent replays before the admission health gate.
    // A client that lost its 202 can recover its existing job ID during a fault;
    // only the branch below the replay check may acquire pins or enqueue work.
    const length = Number(req.headers['content-length']);
    if (req.headers['content-type'] !== 'application/json' || req.headers['transfer-encoding'] || !Number.isSafeInteger(length) || length < 2 || length > MAX_BODY) { fail(length > MAX_BODY ? 413 : 400, 'upscale_request_invalid'); return true; }
    if (readers >= 2) { fail(429, 'upscale_admission_full'); return true; }
    readers++; let timer;
    try {
      timer = setTimeout(() => req.destroy(), 5000); timer.unref();
      const parts = []; let received = 0;
      for await (const part of req) { received += part.length; if (received > length) throw new Error('invalid'); parts.push(part); }
      clearTimeout(timer);
      if (received !== length) throw new Error('invalid');
      const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
      const bodyKeys = legacyCancel ? ['request_id'] : operator ? ['request_id', 'payload', 'acceptance_case'] : ['request_id', 'payload'];
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !bodyKeys.includes(key)) || typeof body.request_id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(body.request_id)) throw new Error('invalid');
      const key = `${prefix}\n${ownerKey}\n${body.request_id}`;
      if (legacyCancel) { const job = jobs.get(keys.get(key)); if (!job) fail(404, 'upscale_job_not_found'); else await cancel(job); return true; }
      const settings = validateUpscalePayload(body.payload); if (!settings) throw new Error('invalid');
      const faultCase = body.acceptance_case;
      const barrier = operator && operatorLifecycleAcceptance && typeof faultCase === 'string' && Object.hasOwn(VIDEO_BARRIER_CASES, faultCase);
      const allocatorOom = operator && operatorLifecycleAcceptance && faultCase === VIDEO_OOM_CASE;
      const fault = allocatorOom ? VIDEO_OOM_SPEC : barrier ? VIDEO_BARRIER_CASES[faultCase] :
        operator && operatorFaultAcceptance && typeof faultCase === 'string' && Object.hasOwn(VIDEO_FAULT_CASES, faultCase) ? VIDEO_FAULT_CASES[faultCase] : undefined;
      if (faultCase !== undefined && (!fault || settings.scale !== fault.scale)) { fail(400, 'upscale_acceptance_case_invalid'); return true; }
      const hash = sha(JSON.stringify(fault ? { settings, faultCase } : settings)), existing = jobs.get(keys.get(key));
      if (existing) {
        if (existing.hash !== hash) fail(409, 'upscale_idempotency_conflict');
        else { await existing.prepared; if (existing.admissionFailure) fail(existing.admissionFailure.status, existing.admissionFailure.code); else send(202, { success: true, job: manifest(existing), retention_ms: existing.retentionMs, replayed: true }, { Location: `${prefix}/${existing.id}`, ...(preferred ? { 'Preference-Applied': 'respond-async' } : {}) }); }
        return true;
      }
      if (closing || !(operator ? executionAvailability().ready : availability().operational)) { fail(503, 'sandbox_backend_unavailable'); return true; }
      if (operator && [...jobs.values()].some(job => job.prefix === prefix && !job.finishedAt && !job.admissionFailure)) { fail(429, 'upscale_acceptance_busy'); return true; }
      if (jobs.size >= 4096 || [...jobs.values()].filter(job => !job.finishedAt).length >= 32 || [...jobs.values()].filter(job => job.ownerKey === ownerKey && !job.finishedAt).length >= 4) { fail(429, 'upscale_queue_full'); return true; }
      let prepared, lease, store;
      const job = { id: crypto.randomUUID(), prefix, ownerKey, ownerHash, origin, key, hash, retentionMs: currentRetentionMs(), requestId: body.request_id, status: 'preparing', prepared: new Promise(resolve => { prepared = resolve; }) };
      if (fault) {
        job.faultCase = faultCase; job.observations = {}; job.barrierCase = barrier; job.allocatorOom = allocatorOom;
        if (allocatorOom) job.acceptanceWorkerSha256 = VIDEO_OOM_WORKER_SHA256;
        else if (barrier) job.acceptanceWorkerSha256 = VIDEO_BARRIER_WORKER_SHA256;
      }
      jobs.set(job.id, job); keys.set(key, job.id);
      try {
        // Recover every configured storage root before the first pin/admission.
        // The initializer is supplied by the owning server and must include
        // uploads, Blender artifacts, and this separate Upscale artifact root.
        await storageBudget.ready();
        if (closing || storageFault) throw new Error('storage_unavailable');
        lease = await uploads.pin({ id: settings.upload_id, origin, token });
        if (closing || storageFault) throw new Error('storage_unavailable');
        if (!Number.isSafeInteger(lease.sizeBytes) || lease.sizeBytes < 1 || lease.sizeBytes > MAX_INPUT_BYTES) { job.admissionFailure = { status: 413, code: 'upscale_input_limit' }; fail(413, 'upscale_input_limit'); return true; }
        if (operator) {
          job.operatorFixture = identifyVideoAcceptanceFixture(lease, fault ? [fault.fixture] : undefined);
          if (!job.operatorFixture) {
            job.admissionFailure = { status: 400, code: 'upscale_acceptance_fixture_invalid' };
            fail(job.admissionFailure.status, job.admissionFailure.code);
            return true;
          }
        }
        store = await artifactStore();
        if (closing || storageFault) throw new Error('storage_unavailable');
        const pinned = lease;
        const admitted = jobManager.enqueue({ requestId: job.id, type: operator ? 'upscale-video-acceptance' : 'upscale', model: settings.model, provider: 'local-upscale', resource: 'gpu', origin, ownerHash }, session => execute(job, settings, pinned, store, session));
        job.managerId = admitted.id; job.status = 'queued'; lease = null;
        job.settled = admitted.promise.then(async result => {
          const status = result.quarantined ? 'quarantined' : result.category === 'cancelled' ? 'cancelled' : result.success ? 'completed' : 'failed';
          if (!job.acceptanceWorkerSha256) job.status = status;
          job.code = result.code; job.terminationConfirmed = result.termination_confirmed;
          if (result.success) job.artifact = job.pendingArtifact;
          delete job.pendingArtifact;
          if (!result.quarantined) {
            job.finishedAt = Date.now(); job.expiresAt = job.artifact?.expiresAt || job.finishedAt + job.retentionMs;
            if (!result.success && job.storageRequest) await store.remove(job.storageRequest);
            await pinned.release();
            if (job.acceptanceWorkerSha256) job.observations.storage_cleanup_confirmed = true;
          }
          job.status = status;
          // An uncertain worker preserves its disk marker AND upload lease.
        }, () => { storageFault = true; job.status = 'quarantined'; }).catch(() => { storageFault = true; job.status = 'quarantined'; job.code = 'upscale_storage_cleanup_unconfirmed'; job.artifact = null; });
        send(202, { success: true, job: manifest(job), retention_ms: job.retentionMs }, { Location: `${prefix}/${job.id}`, ...(preferred ? { 'Preference-Applied': 'respond-async' } : {}) });
      } catch (error) {
        job.admissionFailure = { status: error.code === 'NOT_FOUND' ? 404 : error.code === 'UPLOAD_INCOMPLETE' ? 409 : error.code === 'LIMIT_EXCEEDED' ? 429 : 503, code: error.code === 'NOT_FOUND' ? 'upscale_upload_not_found' : 'upscale_storage_unavailable' };
        fail(job.admissionFailure.status, job.admissionFailure.code);
      } finally {
        try { if (!job.managerId) { if (lease) await lease.release(); jobs.delete(job.id); keys.delete(key); } }
        catch { storageFault = true; }
        finally { prepared(); }
      }
    } catch { if (!res.destroyed && !res.writableEnded) fail(400, 'upscale_request_invalid'); }
    finally { clearTimeout(timer); readers--; }
    return true;
    async function cancel(job) {
      await job.prepared;
      if (job.barrierCase && (job.faultCase !== 'cancel-running' || !job.barrierActive ||
          jobManager.running.get(job.managerId)?.status !== 'running')) {
        fail(409, 'upscale_acceptance_barrier_not_active'); return;
      }
      const cancelled = jobManager.cancel(job.managerId, { origin, ownerHash });
      if (cancelled && !jobManager.running.has(job.managerId)) await job.settled;
      send(200, { success: true, cancel_requested: cancelled, job: manifest(job) });
    }
  }
  function close() {
    if (!closePromise) {
      closing = true; clearInterval(cleanupTimer);
      const activeDownloads = [...downloads];
      for (const download of activeDownloads) download.abort();
      closePromise = (async () => {
        const pending = [...jobs.values()];
        await Promise.all(pending.map(job => job.prepared));
        for (const job of pending) if (job.managerId) jobManager.cancel(job.managerId, { origin: job.origin, ownerHash: job.ownerHash });
        await Promise.all(pending.map(job => job.settled));
        await Promise.all(activeDownloads.map(download => download.done));
        if (storageFault || pending.some(job => job.status === 'quarantined')) throw new Error('Upscale termination or storage cleanup is unconfirmed; supervised recovery required.');
        if (storePromise) await (await storePromise).close();
      })();
    }
    return closePromise;
  }
  return { handle, close, availability, initializeStorage: () => config.artifactRoot && config.artifactPrivateRootConfirmed === true ? artifactStore() : Promise.resolve() };
}

module.exports = { createUpscaleRoutes, upscaleConfigFromEnv, UPSCALE_PREFIX: PREFIX };

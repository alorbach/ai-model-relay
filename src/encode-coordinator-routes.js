'use strict';

const crypto = require('crypto');
const { Readable, PassThrough, Transform } = require('stream');
const { once } = require('events');
const { pipeline } = require('stream/promises');
const { RenderArtifactStore } = require('./render-artifact-store');
const { RenderStorageBudget } = require('./render-storage-budget');
const { BLENDER_STORAGE_BOUNDS } = require('./relay-settings');
const { createEncodeSandbox, validateEncodeSettings, MAX_INPUT_BYTES, MAX_OUTPUT_BYTES } = require('./render-encode-sandbox');
const PREFIX = '/v1/relay/jobs/encode';
const ITEM = new RegExp(`^${PREFIX}/([0-9a-f-]{36})(?:/(cancel|artifacts/result))?$`);
const MAX_BODY = 16384;
const TTL = 24 * 60 * 60 * 1000;
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const failure = (code, confirmed = true) => ({ success: false, code, termination_confirmed: confirmed });

function encodeConfigFromEnv(env = process.env) {
  return { enabled: env.AI_MODEL_RELAY_ENCODE_SANDBOX_ENABLED === '1',
    dockerExecutable: env.AI_MODEL_RELAY_ENCODE_DOCKER || '', imageId: env.AI_MODEL_RELAY_ENCODE_IMAGE || '',
    timeoutMs: env.AI_MODEL_RELAY_ENCODE_TIMEOUT_MS === undefined ? 900000 : Number(env.AI_MODEL_RELAY_ENCODE_TIMEOUT_MS),
    artifactRoot: env.AI_MODEL_RELAY_ENCODE_ARTIFACT_ROOT,
    artifactPrivateRootConfirmed: env.AI_MODEL_RELAY_ENCODE_ARTIFACT_PRIVATE_ROOT_CONFIRMED === '1',
    validationEvidence: { image_id: env.AI_MODEL_RELAY_ENCODE_VALIDATED_IMAGE || '',
      nvenc_encode_verified: env.AI_MODEL_RELAY_ENCODE_NVENC_VERIFIED === '1',
      independent_video_verifier_verified: env.AI_MODEL_RELAY_ENCODE_VERIFIER_VERIFIED === '1' } };
}

// These dependencies are server-owned capabilities, never HTTP payload fields.
// Two separate instances are intentional: the GPU producer and CPU verifier run
// concurrently, each with its own container/termination accounting.
function createEncodeRoutes({ config = {}, jobManager, security, requirePairing, uploads, storageBudget,
  getStorageSettings = () => ({ retention_ms: config.retentionMs ?? TTL }),
  sandbox = createEncodeSandbox(config), verifier = createEncodeSandbox(config) }) {
  const jobs = new Map(), keys = new Map(), downloads = new Set();
  const configuredImageId = config.imageId;
  const downloadIdleTimeoutMs = config.downloadIdleTimeoutMs ?? 30000;
  if (!Number.isSafeInteger(downloadIdleTimeoutMs) || downloadIdleTimeoutMs < 10 || downloadIdleTimeoutMs > 120000) throw new Error('Invalid Encode download idle timeout');
  let closing = false, storageFault = false, readers = 0, storePromise, cleanupTimer, cleanupPending = false, closePromise;
  function currentRetentionMs() {
    const bound = BLENDER_STORAGE_BOUNDS.retention_ms;
    try { const value = getStorageSettings()?.retention_ms; return Number.isSafeInteger(value) && value >= bound.min && value <= bound.max && (value - bound.min) % bound.step === 0 ? value : null; }
    catch { return null; }
  }
  function availability() {
    const encode = sandbox.availability(), verify = verifier.availability();
    const evidence = config.validationEvidence;
    const validated = config.imageId === configuredImageId && /^sha256:[a-f0-9]{64}$/.test(config.imageId || '') && evidence?.image_id === config.imageId &&
      evidence.nvenc_encode_verified === true && evidence.independent_video_verifier_verified === true;
    const sharedLedger = storageBudget instanceof RenderStorageBudget && typeof storageBudget.initializer === 'function';
    const storage = sharedLedger && !!uploads?.pin && !!config.artifactRoot && config.artifactPrivateRootConfirmed === true;
    return { enabled: config.enabled === true, operational: config.enabled === true && validated && storage && currentRetentionMs() !== null && !closing && !storageFault &&
      encode.execution_configured === true && verify.content_verification_available === true && !encode.quarantined && !verify.quarantined,
    image_validation_evidence_matches: validated, content_verification_available: verify.content_verification_available === true,
    process_local_only: true, storage_configured: storage, max_input_bytes: MAX_INPUT_BYTES, max_output_bytes: MAX_OUTPUT_BYTES,
    gpu_memory_isolated: false, real_container_validated: validated, retention_ms: currentRetentionMs() };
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
      status_url: `${PREFIX}/${job.id}`, cancel_url: `${PREFIX}/${job.id}/cancel`,
      ...(job.code ? { code: job.code } : {}), ...(job.terminationConfirmed !== undefined ? { termination_confirmed: job.terminationConfirmed } : {}),
      artifacts: job.artifact ? [{ index: 'result', mime_type: 'video/mp4', size_bytes: job.artifact.sizeBytes, sha256: job.artifact.sha256, url: `${PREFIX}/${job.id}/artifacts/result` }] : [] };
  }
  async function execute(job, settings, pinned, store, session) {
    let request, worker, source, input, encoding, checked, publishing, verifiedStream;
    const output = new PassThrough({ highWaterMark: 65536 }), verifyInput = new PassThrough({ highWaterMark: 65536 });
    output.on('error', () => {}); verifyInput.on('error', () => {});
    const controller = new AbortController(), abort = () => controller.abort();
    session.signal?.addEventListener('abort', abort, { once: true }); if (session.signal?.aborted) abort();
    let encodeResult, verifyResult, attempted = false, verifierAttempted = false, result;
    try {
      await store.cleanup();
      const control = Buffer.from(JSON.stringify(settings));
      const reservation = await store.reserve({ owner: sha(job.ownerKey), jobId: job.id,
        inputs: [{ sizeBytes: control.length, sha256: sha(control) }], maxOutputBytes: MAX_OUTPUT_BYTES, retentionMs: job.retentionMs });
      request = { id: reservation.id, owner: sha(job.ownerKey), jobId: job.id }; job.storageRequest = request;
      await store.writeInput(request, 0, Readable.from([control]));
      worker = await store.acquireWorker(request);
      source = await pinned.open();
      let count = 0;
      input = source.pipe(new Transform({ transform(bytes, enc, cb) {
        count += bytes.length; cb(count > pinned.sizeBytes ? new Error('input_limit') : null, bytes);
      }, flush(cb) { cb(count === pinned.sizeBytes ? null : new Error('input_size_mismatch')); } }));
      input.on('error', () => {});
      source.on('error', error => input.destroy(error));
      const workerSession = { ...session, signal: controller.signal };
      attempted = true;
      encoding = Promise.resolve().then(() => sandbox.runStream(settings, workerSession, input, output))
        .catch(() => failure('encode_termination_unconfirmed', false)).then(value => {
          encodeResult = value;
          if (value?.success && value.termination_confirmed === true) output.end(); else output.destroy(new Error('encode_failed'));
          return value;
        });
      verifierAttempted = true;
      checked = Promise.resolve().then(() => verifier.verifyVideo(settings, verifyInput, controller.signal))
        .catch(() => failure('encode_verifier_termination_unconfirmed', false)).then(value => {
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
      result = { success: true, content_verified: true, publication_approved: true, termination_confirmed: true };
    } catch (error) {
      controller.abort(); output.destroy(); verifyInput.destroy(); input?.destroy(); source?.destroy(); verifiedStream?.destroy();
      await Promise.all([encoding, checked, publishing].filter(Boolean).map(promise => promise.catch(() => {})));
      const confirmed = (!attempted || encodeResult?.termination_confirmed === true) && (!verifierAttempted || verifyResult?.termination_confirmed === true);
      result = failure(!confirmed ? 'encode_termination_unconfirmed' : controller.signal.aborted && session.signal?.aborted ? 'encode_cancelled' : error.code === 'LIMIT_EXCEEDED' ? 'encode_artifact_quota' : 'encode_artifact_invalid', confirmed);
    } finally {
      output.destroy(); verifyInput.destroy(); source?.destroy(); input?.destroy(); verifiedStream?.destroy();
      session.signal?.removeEventListener('abort', abort);
      if (worker && result?.termination_confirmed === true) {
        try { await store.releaseWorker(request, worker); }
        catch { storageFault = true; result = failure('encode_storage_cleanup_unconfirmed'); delete job.pendingArtifact; }
      }
    }
    return result;
  }
  async function handle(req, res, url) {
    const raw = String(req.url || '').split('?')[0];
    if (raw !== PREFIX && !raw.startsWith(PREFIX + '/') && url.pathname !== PREFIX && !url.pathname.startsWith(PREFIX + '/')) return false;
    let origin = '';
    const send = (status, body, extra = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}), ...extra }); res.end(status === 204 ? undefined : JSON.stringify(body)); };
    const fail = (status, code) => send(status, { success: false, code });
    res.setHeader('Connection', 'close');
    if (url.search || raw !== url.pathname || raw.includes('%') || raw.includes('\\')) { fail(400, 'encode_request_invalid'); return true; }
    if (req.method === 'OPTIONS') {
      origin = security.normalizeOrigin(req.headers.origin || '');
      if (!origin || origin !== req.headers.origin || !security.getPairing(origin)) { origin = ''; fail(403, 'origin_not_paired'); return true; }
      send(204, {}, { 'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Alorbach-Bridge-Token', 'Access-Control-Allow-Private-Network': 'true' }); return true;
    }
    const token = req.headers['x-alorbach-bridge-token'];
    if (typeof token !== 'string' || !token || token.length > 4096 || token.trim() !== token) { fail(403, 'origin_not_paired'); return true; }
    origin = requirePairing(req, res, security); if (!origin) return true;
    if (origin !== req.headers.origin) { fail(403, 'origin_not_paired'); return true; }
    const ownerHash = sha(token), ownerKey = `${origin}\n${ownerHash}`;
    prune();
    const legacyCancel = raw === `${PREFIX}/cancel`;
    if (raw !== PREFIX && !legacyCancel) {
      const match = ITEM.exec(raw), job = match && jobs.get(match[1]);
      if (!job || job.ownerKey !== ownerKey) { fail(404, 'encode_job_not_found'); return true; }
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) { fail(400, 'encode_request_invalid'); return true; }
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
          if (!job.artifact) { fail(404, 'encode_artifact_not_found'); return true; }
          stream = await (await artifactStore()).openArtifactStream(job.artifact.request);
          if (closing || storageFault || download.cancelled || res.destroyed) throw new Error('download_unavailable');
          res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': job.artifact.sizeBytes, 'Content-Disposition': 'attachment; filename="encoded.mp4"', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': origin, Vary: 'Origin' });
          await pipeline(stream, res);
        } catch { if (res.headersSent || res.destroyed) res.destroy(); else if (closing || storageFault) fail(503, 'sandbox_backend_unavailable'); else fail(404, 'encode_artifact_not_found'); }
        finally {
          res.off('close', onDisconnect); res.off('timeout', onDisconnect); res.setTimeout(0);
          if (stream && !stream.closed) { const closed = once(stream, 'close').catch(() => {}); stream.destroy(); await closed; }
          downloads.delete(download); downloadDone();
        }
      } else fail(405, 'method_not_allowed');
      return true;
    }
    if (req.method !== 'POST') { fail(405, 'method_not_allowed'); return true; }
    // An accepted owner-bound record may need reconciliation after its 202 was
    // lost. A storage fault must not hide that ID. Permit only bounded parsing
    // for owners with existing records; the later admission gate still rejects
    // every new request, and a fully disabled endpoint rejects before body I/O.
    const faultReplayPossible = !legacyCancel && config.enabled === true && storageFault && [...jobs.values()].some(job => job.ownerKey === ownerKey);
    if ((!legacyCancel || config.enabled !== true) && !availability().operational && !faultReplayPossible) { fail(503, 'sandbox_backend_unavailable'); return true; }
    const length = Number(req.headers['content-length']);
    if (req.headers['content-type'] !== 'application/json' || req.headers['transfer-encoding'] || !Number.isSafeInteger(length) || length < 2 || length > MAX_BODY) { fail(length > MAX_BODY ? 413 : 400, 'encode_request_invalid'); return true; }
    if (readers >= 2) { fail(429, 'encode_admission_full'); return true; }
    readers++; let timer;
    try {
      timer = setTimeout(() => req.destroy(), 5000); timer.unref();
      const parts = []; let received = 0;
      for await (const part of req) { received += part.length; if (received > length) throw new Error('invalid'); parts.push(part); }
      clearTimeout(timer);
      if (received !== length) throw new Error('invalid');
      const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !(legacyCancel ? ['request_id'] : ['request_id', 'payload']).includes(key)) || typeof body.request_id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(body.request_id)) throw new Error('invalid');
      const key = `${ownerKey}\n${body.request_id}`;
      if (legacyCancel) { const job = jobs.get(keys.get(key)); if (!job) fail(404, 'encode_job_not_found'); else await cancel(job); return true; }
      const settings = validateEncodeSettings(body.payload); if (!settings) throw new Error('invalid');
      const hash = sha(JSON.stringify(settings)), existing = jobs.get(keys.get(key));
      if (existing) {
        if (existing.hash !== hash) fail(409, 'encode_idempotency_conflict');
        else { await existing.prepared; if (existing.admissionFailure) fail(existing.admissionFailure.status, existing.admissionFailure.code); else send(202, { success: true, job: manifest(existing), retention_ms: existing.retentionMs, replayed: true }); }
        return true;
      }
      if (closing || !availability().operational) { fail(503, 'sandbox_backend_unavailable'); return true; }
      if (jobs.size >= 4096 || [...jobs.values()].filter(job => !job.finishedAt).length >= 32 || [...jobs.values()].filter(job => job.ownerKey === ownerKey && !job.finishedAt).length >= 4) { fail(429, 'encode_queue_full'); return true; }
      let prepared, lease, store;
      const job = { id: crypto.randomUUID(), ownerKey, ownerHash, origin, key, hash, retentionMs: currentRetentionMs(), requestId: body.request_id, status: 'preparing', prepared: new Promise(resolve => { prepared = resolve; }) };
      jobs.set(job.id, job); keys.set(key, job.id);
      try {
        // Recover every configured storage root before the first pin/admission.
        // The initializer is supplied by the owning server and must include
        // uploads, Blender artifacts, and this separate Encode artifact root.
        await storageBudget.ready();
        if (closing || storageFault) throw new Error('storage_unavailable');
        lease = await uploads.pin({ id: settings.upload_id, origin, token });
        if (closing || storageFault) throw new Error('storage_unavailable');
        if (!Number.isSafeInteger(lease.sizeBytes) || lease.sizeBytes < 1 || lease.sizeBytes > MAX_INPUT_BYTES) { job.admissionFailure = { status: 413, code: 'encode_input_limit' }; fail(413, 'encode_input_limit'); return true; }
        store = await artifactStore();
        if (closing || storageFault) throw new Error('storage_unavailable');
        const pinned = lease;
        const admitted = jobManager.enqueue({ requestId: job.id, type: 'encode', model: 'nvenc-sandbox', provider: 'local-encode', resource: 'gpu', origin, ownerHash }, session => execute(job, settings, pinned, store, session));
        job.managerId = admitted.id; job.status = 'queued'; lease = null;
        job.settled = admitted.promise.then(async result => {
          job.status = result.quarantined ? 'quarantined' : result.category === 'cancelled' ? 'cancelled' : result.success ? 'completed' : 'failed';
          job.code = result.code; job.terminationConfirmed = result.termination_confirmed;
          if (result.success) job.artifact = job.pendingArtifact;
          delete job.pendingArtifact;
          if (!result.quarantined) {
            job.finishedAt = Date.now(); job.expiresAt = job.artifact?.expiresAt || job.finishedAt + job.retentionMs;
            if (!result.success && job.storageRequest) await store.remove(job.storageRequest);
            await pinned.release();
          }
          // An uncertain worker preserves its disk marker AND upload lease.
        }, () => { storageFault = true; job.status = 'quarantined'; }).catch(() => { storageFault = true; job.status = 'failed'; job.code = 'encode_storage_cleanup_unconfirmed'; job.artifact = null; });
        send(202, { success: true, job: manifest(job), retention_ms: job.retentionMs });
      } catch (error) {
        job.admissionFailure = { status: error.code === 'NOT_FOUND' ? 404 : error.code === 'UPLOAD_INCOMPLETE' ? 409 : error.code === 'LIMIT_EXCEEDED' ? 429 : 503, code: error.code === 'NOT_FOUND' ? 'encode_upload_not_found' : 'encode_storage_unavailable' };
        fail(job.admissionFailure.status, job.admissionFailure.code);
      } finally {
        try { if (!job.managerId) { if (lease) await lease.release(); jobs.delete(job.id); keys.delete(key); } }
        catch { storageFault = true; }
        finally { prepared(); }
      }
    } catch { if (!res.destroyed && !res.writableEnded) fail(400, 'encode_request_invalid'); }
    finally { clearTimeout(timer); readers--; }
    return true;
    async function cancel(job) {
      await job.prepared;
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
        if (storageFault || pending.some(job => job.status === 'quarantined')) throw new Error('Encode termination or storage cleanup is unconfirmed; supervised recovery required.');
        if (storePromise) await (await storePromise).close();
      })();
    }
    return closePromise;
  }
  return { handle, close, availability, initializeStorage: () => config.artifactRoot && config.artifactPrivateRootConfirmed === true ? artifactStore() : Promise.resolve() };
}

module.exports = { createEncodeRoutes, encodeConfigFromEnv, ENCODE_PREFIX: PREFIX };

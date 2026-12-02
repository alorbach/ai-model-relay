'use strict';

const crypto = require('crypto');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { RenderArtifactStore } = require('./render-artifact-store');
const { RenderStorageBudget } = require('./render-storage-budget');
const { BLENDER_STORAGE_BOUNDS } = require('./relay-settings');
const { createAsrSandbox, validateAsrSettings, parseResult, MAX_INPUT_BYTES, MAX_OUTPUT_BYTES, MAX_DURATION_SECONDS } = require('./asr-sandbox');
const PREFIX = '/v1/relay/jobs/asr';
const ITEM = new RegExp(`^${PREFIX}/([0-9a-f-]{36})(?:/(cancel|artifacts/(?:json|srt)))?$`);
const MAX_BODY = 16384;
const DOWNLOAD_IDLE_MS = 30000;
const TTL = 24 * 60 * 60 * 1000;
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const failure = (code, confirmed = true) => ({ success: false, code, termination_confirmed: confirmed });
const PUBLIC_WORKER_FAILURE_CODES = new Set([
  'asr_busy', 'asr_cancelled', 'asr_cli_error', 'asr_exit_unconfirmed', 'asr_failed',
  'asr_input_error', 'asr_input_limit', 'asr_operator_configuration_required', 'asr_output_invalid',
  'asr_output_limit', 'asr_payload_invalid', 'asr_sandbox_failed', 'asr_stream_invalid',
  'asr_timeout', 'asr_word_timestamps_missing',
]);

function asrConfigFromEnv(env = process.env) {
  return { enabled: env.AI_MODEL_RELAY_ASR_SANDBOX_ENABLED === '1',
    dockerExecutable: env.AI_MODEL_RELAY_ASR_DOCKER || '', imageId: env.AI_MODEL_RELAY_ASR_IMAGE || '',
    timeoutMs: env.AI_MODEL_RELAY_ASR_TIMEOUT_MS === undefined ? 900000 : Number(env.AI_MODEL_RELAY_ASR_TIMEOUT_MS),
    artifactRoot: env.AI_MODEL_RELAY_ASR_ARTIFACT_ROOT,
    artifactPrivateRootConfirmed: env.AI_MODEL_RELAY_ASR_ARTIFACT_PRIVATE_ROOT_CONFIRMED === '1',
    validationEvidence: { image_id: env.AI_MODEL_RELAY_ASR_VALIDATED_IMAGE || '',
      cuda_asr_verified: env.AI_MODEL_RELAY_ASR_CUDA_VERIFIED === '1',
      word_timestamps_verified: env.AI_MODEL_RELAY_ASR_WORD_TIMESTAMPS_VERIFIED === '1',
      cancellation_removal_verified: env.AI_MODEL_RELAY_ASR_CANCELLATION_VERIFIED === '1' } };
}

function validateAsrPayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['upload_id', 'source_mime_type', 'language'].includes(key)) ||
      typeof value.upload_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.upload_id) ||
      value.source_mime_type !== 'audio/wav') return null;
  const settings = validateAsrSettings({ language: value.language });
  return settings ? { upload_id: value.upload_id, source_mime_type: 'audio/wav', ...settings } : null;
}

function normalizeTranscript(value) {
  const raw = Buffer.from(JSON.stringify({ text: value.text, language: value.language,
    duration: value.duration, words: value.words, segments: value.segments }));
  const transcript = parseResult(raw);
  // Each SRT word cue uses precisely the same timing pair exported in JSON.
  // Sentence alignment and grouping are deliberately not inferred here.
  const time = seconds => {
    const n = Math.round(seconds * 1000);
    return `${String(Math.floor(n / 3600000)).padStart(2, '0')}:${String(Math.floor(n / 60000) % 60).padStart(2, '0')}:${String(Math.floor(n / 1000) % 60).padStart(2, '0')},${String(n % 1000).padStart(3, '0')}`;
  };
  const srt = transcript.words.map((word, index) => `${index + 1}\n${time(word.start)} --> ${time(word.end)}\n${word.word.replace(/\s+/g, ' ').trim()}\n`).join('\n') || '\n';
  const json = Buffer.from(JSON.stringify({ ...transcript, srt })), bytes = Buffer.from(srt);
  if (json.length > MAX_OUTPUT_BYTES || bytes.length > MAX_OUTPUT_BYTES) throw new Error('output_limit');
  return { json, srt: bytes };
}

// These dependencies are server-owned capabilities, never HTTP payload fields.
// Persist worker markers before entering CUDA; uncertain exit preserves the
// source lease, storage markers and the process-wide JobManager GPU lane.
function createAsrRoutes({ config = {}, jobManager, security, requirePairing, uploads, storageBudget,
  getStorageSettings = () => ({ retention_ms: config.retentionMs ?? TTL }),
  sandbox = createAsrSandbox(config) }) {
  const jobs = new Map(), keys = new Map(), downloads = new Set(), downloadOpenings = new Set();
  const configuredImageId = config.imageId;
  let closing = false, storageFault = false, readers = 0, storePromise, cleanupTimer, cleanupPending = false, closePromise;
  function currentRetentionMs() {
    const bound = BLENDER_STORAGE_BOUNDS.retention_ms;
    try { const value = getStorageSettings()?.retention_ms; return Number.isSafeInteger(value) && value >= bound.min && value <= bound.max && (value - bound.min) % bound.step === 0 ? value : null; }
    catch { return null; }
  }
  function availability() {
    const asr = sandbox.availability();
    const evidence = config.validationEvidence;
    const validated = config.imageId === configuredImageId && /^sha256:[a-f0-9]{64}$/.test(config.imageId || '') && evidence?.image_id === config.imageId &&
      evidence.cuda_asr_verified === true && evidence.word_timestamps_verified === true && evidence.cancellation_removal_verified === true;
    const sharedLedger = storageBudget instanceof RenderStorageBudget && typeof storageBudget.initializer === 'function';
    const storage = sharedLedger && !!uploads?.pin && !!config.artifactRoot && config.artifactPrivateRootConfirmed === true;
    return { enabled: config.enabled === true, operational: config.enabled === true && validated && storage && currentRetentionMs() !== null && !closing && !storageFault &&
      asr.configured === true && !asr.quarantined,
    image_validation_evidence_matches: validated, cuda_verified_by_operator: validated,
    process_local_only: true, storage_configured: storage, max_input_bytes: MAX_INPUT_BYTES, max_output_bytes: MAX_OUTPUT_BYTES,
    gpu_memory_isolated: false, max_duration_seconds: MAX_DURATION_SECONDS, input_format: 'mono 16 kHz signed 16-bit PCM WAV', real_container_validated: validated, retention_ms: currentRetentionMs() };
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
      artifacts: (job.artifacts || []).map(item => ({ index: item.index, mime_type: item.mimeType, size_bytes: item.sizeBytes, sha256: item.sha256, url: `${PREFIX}/${job.id}/artifacts/${item.index}` })) };
  }
  async function execute(job, settings, pinned, store, session) {
    let source, input, attempted = false, workerResult, result;
    const records = []; job.storageRequests = [];
    try {
      const control = Buffer.from(JSON.stringify(settings));
      // Reserve both deliverables and persist markers BEFORE GPU execution.
      for (const index of ['json', 'srt']) {
        const jobId = crypto.randomUUID();
        const reservation = await store.reserve({ owner: sha(job.ownerKey), jobId,
          inputs: [{ sizeBytes: control.length, sha256: sha(control) }],
          maxOutputBytes: MAX_OUTPUT_BYTES, retentionMs: job.retentionMs });
        const request = { id: reservation.id, owner: sha(job.ownerKey), jobId };
        job.storageRequests.push(request);
        const record = { index, request }; records.push(record);
        await store.writeInput(request, 0, Readable.from([control]));
        record.worker = await store.acquireWorker(request);
      }
      if (session.signal?.aborted) throw new Error('cancelled');
      source = await pinned.open();
      let count = 0, complete = false;
      input = source.pipe(new Transform({ transform(bytes, enc, cb) {
        count += bytes.length; cb(count > pinned.sizeBytes ? new Error('input_limit') : null, bytes);
      }, flush(cb) { complete = count === pinned.sizeBytes; cb(complete ? null : new Error('input_size_mismatch')); } }));
      input.on('error', () => {}); source.on('error', error => input.destroy(error));
      attempted = true;
      try { workerResult = await sandbox.run({ language: settings.language }, session, input); }
      catch { workerResult = failure('asr_termination_unconfirmed', false); }
      if (workerResult?.termination_confirmed !== true) throw new Error('termination_unconfirmed');
      if (session.signal?.aborted) throw new Error('cancelled');
      if (workerResult.success !== true) {
        const code = workerResult.code;
        result = failure(PUBLIC_WORKER_FAILURE_CODES.has(code) ? code : 'asr_sandbox_failed');
      } else {
        if (!complete || !input.readableEnded) throw new Error('input_incomplete');
        const normalized = normalizeTranscript(workerResult);
        for (const record of records) {
          const bytes = normalized[record.index];
          const published = await store.publishOutput(record.request, record.worker,
            { stream: Readable.from([bytes]), sizeBytes: bytes.length, sha256: sha(bytes) });
          record.artifact = { index: record.index, request: record.request,
            mimeType: record.index === 'json' ? 'application/json' : 'application/x-subrip',
            expiresAt: published.expiresAt, ...published.output };
        }
        if (session.signal?.aborted) throw new Error('cancelled');
        job.pendingArtifacts = records.map(record => record.artifact);
        result = { success: true, termination_confirmed: true };
      }
    } catch (error) {
      result = failure(attempted && workerResult?.termination_confirmed !== true ? 'asr_termination_unconfirmed' :
        error.code === 'LIMIT_EXCEEDED' ? 'asr_artifact_quota' : 'asr_artifact_invalid', !attempted || workerResult?.termination_confirmed === true);
    } finally {
      source?.destroy(); input?.destroy();
      if (!attempted || workerResult?.termination_confirmed === true) {
        try { for (const record of records) if (record.worker) await store.releaseWorker(record.request, record.worker); }
        catch { storageFault = true; delete job.pendingArtifacts; result = failure('asr_storage_cleanup_unconfirmed', false); }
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
    if (url.search || raw !== url.pathname || raw.includes('%') || raw.includes('\\')) { fail(400, 'asr_request_invalid'); return true; }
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
      if (!job || job.ownerKey !== ownerKey) { fail(404, 'asr_job_not_found'); return true; }
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) { fail(400, 'asr_request_invalid'); return true; }
      if (!match[2] && req.method === 'GET') send(200, { success: true, job: manifest(job), retention_ms: job.retentionMs });
      else if ((!match[2] && req.method === 'DELETE') || (match[2] === 'cancel' && req.method === 'POST')) await cancel(job);
      else if (match[2]?.startsWith('artifacts/') && req.method === 'GET') {
        if (closing || storageFault) { fail(503, 'sandbox_backend_unavailable'); return true; }
        let stream;
        const onIdle = () => { stream?.destroy(); res.destroy(); };
        try {
          const artifact = job.artifacts?.find(item => item.index === match[2].split('/')[1]);
          if (!artifact) { fail(404, 'asr_artifact_not_found'); return true; }
          res.setTimeout(DOWNLOAD_IDLE_MS, onIdle);
          // Register before the first await. Shutdown must await an opening even
          // if the artifact store has not returned its reader yet.
          const opening = Promise.resolve().then(async () => {
            const opened = await (await artifactStore()).openArtifactStream(artifact.request);
            downloads.add(opened); opened.once('close', () => downloads.delete(opened));
            return opened;
          });
          downloadOpenings.add(opening);
          opening.then(() => downloadOpenings.delete(opening), () => downloadOpenings.delete(opening));
          stream = await opening;
          if (closing || storageFault || res.destroyed) throw new Error('download_unavailable');
          res.writeHead(200, { 'Content-Type': artifact.mimeType, 'Content-Length': artifact.sizeBytes, 'Content-Disposition': `attachment; filename="transcript.${artifact.index}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': origin, Vary: 'Origin' });
          await pipeline(stream, res);
        } catch { if (res.headersSent) res.destroy(); else if (!res.destroyed) fail(404, 'asr_artifact_not_found'); }
        finally { res.setTimeout(0); res.removeListener('timeout', onIdle); stream?.destroy(); }
      } else fail(405, 'method_not_allowed');
      return true;
    }
    if (req.method !== 'POST') { fail(405, 'method_not_allowed'); return true; }
    // Disabled routes reject before body ingestion, including legacy cancel.
    // An enabled but faulted backend still parses a bounded authenticated replay
    // so a client can recover a job ID after losing its original 202 response.
    if (config.enabled !== true) { fail(503, 'sandbox_backend_unavailable'); return true; }
    const length = Number(req.headers['content-length']);
    if (req.headers['content-type'] !== 'application/json' || req.headers['transfer-encoding'] || !Number.isSafeInteger(length) || length < 2 || length > MAX_BODY) { fail(length > MAX_BODY ? 413 : 400, 'asr_request_invalid'); return true; }
    if (readers >= 2) { fail(429, 'asr_admission_full'); return true; }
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
      if (legacyCancel) { const job = jobs.get(keys.get(key)); if (!job) fail(404, 'asr_job_not_found'); else await cancel(job); return true; }
      const settings = validateAsrPayload(body.payload); if (!settings) throw new Error('invalid');
      const hash = sha(JSON.stringify(settings)), existing = jobs.get(keys.get(key));
      if (existing) {
        if (existing.hash !== hash) fail(409, 'asr_idempotency_conflict');
        else { await existing.prepared; if (existing.admissionFailure) fail(existing.admissionFailure.status, existing.admissionFailure.code); else send(202, { success: true, job: manifest(existing), retention_ms: existing.retentionMs, replayed: true }); }
        return true;
      }
      if (closing || !availability().operational) { fail(503, 'sandbox_backend_unavailable'); return true; }
      if (jobs.size >= 4096 || [...jobs.values()].filter(job => !job.finishedAt).length >= 32 || [...jobs.values()].filter(job => job.ownerKey === ownerKey && !job.finishedAt).length >= 4) { fail(429, 'asr_queue_full'); return true; }
      let prepared, lease, store;
      const job = { id: crypto.randomUUID(), ownerKey, ownerHash, origin, key, hash, retentionMs: currentRetentionMs(), requestId: body.request_id, status: 'preparing', prepared: new Promise(resolve => { prepared = resolve; }) };
      jobs.set(job.id, job); keys.set(key, job.id);
      try {
        // Recover every configured storage root before the first pin/admission.
        // The initializer is supplied by the owning server and must include
        // uploads, Blender artifacts, and this separate Asr artifact root.
        await storageBudget.ready();
        if (closing || storageFault) throw new Error('admission_unavailable');
        lease = await uploads.pin({ id: settings.upload_id, origin, token });
        if (closing || storageFault) throw new Error('admission_unavailable');
        if (!Number.isSafeInteger(lease.sizeBytes) || lease.sizeBytes < 1 || lease.sizeBytes > MAX_INPUT_BYTES) { job.admissionFailure = { status: 413, code: 'asr_input_limit' }; fail(413, 'asr_input_limit'); return true; }
        store = await artifactStore();
        const pinned = lease;
        if (closing || storageFault) throw new Error('admission_unavailable');
        const admitted = jobManager.enqueue({ requestId: job.id, type: 'asr', model: 'whisper-cuda-sandbox', provider: 'local-asr', resource: 'gpu', origin, ownerHash }, session => execute(job, settings, pinned, store, session));
        job.managerId = admitted.id; job.status = 'queued'; lease = null;
        job.settled = admitted.promise.then(async result => {
          job.code = result.code; job.terminationConfirmed = result.termination_confirmed;
          if (!result.quarantined) {
            if (!result.success) for (const request of job.storageRequests || []) await store.remove(request);
            await pinned.release();
            if (result.success) job.artifacts = job.pendingArtifacts;
            job.finishedAt = Date.now();
            job.expiresAt = job.artifacts?.length ? Math.min(...job.artifacts.map(item => item.expiresAt)) : job.finishedAt + job.retentionMs;
          }
          delete job.pendingArtifacts;
          job.status = result.quarantined ? 'quarantined' : result.category === 'cancelled' ? 'cancelled' : result.success ? 'completed' : 'failed';
          // An uncertain worker preserves its disk marker AND upload lease.
        }, () => { storageFault = true; job.status = 'quarantined'; }).catch(() => { storageFault = true; job.status = 'quarantined'; job.code = 'asr_storage_cleanup_unconfirmed'; job.artifacts = []; });
        send(202, { success: true, job: manifest(job), retention_ms: job.retentionMs });
      } catch (error) {
        job.admissionFailure = { status: error.code === 'NOT_FOUND' ? 404 : error.code === 'UPLOAD_INCOMPLETE' ? 409 : error.code === 'LIMIT_EXCEEDED' ? 429 : 503, code: error.code === 'NOT_FOUND' ? 'asr_upload_not_found' : 'asr_storage_unavailable' };
        fail(job.admissionFailure.status, job.admissionFailure.code);
      } finally {
        try { if (!job.managerId) { if (lease) await lease.release(); jobs.delete(job.id); keys.delete(key); } }
        catch { storageFault = true; }
        finally { prepared(); }
      }
    } catch { if (!res.destroyed && !res.writableEnded) fail(400, 'asr_request_invalid'); }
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
      closePromise = (async () => {
        const pending = [...jobs.values()];
        await Promise.all(pending.map(job => job.prepared));
        for (const job of pending) if (job.managerId) jobManager.cancel(job.managerId, { origin: job.origin, ownerHash: job.ownerHash });
        await Promise.all(pending.map(job => job.settled));
        await Promise.allSettled([...downloadOpenings]);
        await Promise.all([...downloads].map(stream => new Promise(resolve => { if (stream.closed) return resolve(); stream.once('close', resolve); stream.destroy(); })));
        if (storageFault || pending.some(job => job.status === 'quarantined')) throw new Error('Asr termination or storage cleanup is unconfirmed; supervised recovery required.');
        if (storePromise) await (await storePromise).close();
      })();
    }
    return closePromise;
  }
  return { handle, close, availability, initializeStorage: () => config.artifactRoot && config.artifactPrivateRootConfirmed === true ? artifactStore() : Promise.resolve() };
}

module.exports = { createAsrRoutes, asrConfigFromEnv, ASR_PREFIX: PREFIX, validateAsrPayload, normalizeTranscript };

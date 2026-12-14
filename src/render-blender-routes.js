'use strict';

const crypto = require('crypto');
const fs = require('fs/promises');
const { Readable, PassThrough } = require('stream');
const { pipeline } = require('stream/promises');
const { RenderArtifactStore } = require('./render-artifact-store');
const { createBlenderSandbox, validateStreamSettings } = require('./render-blender-sandbox');
const { validatedArtifactStream } = require('./render-blender-integrity');
const { repackPartialPngZip } = require('./render-blender-partial');
const relaySettings = require('./relay-settings');
const PREFIX = '/v1/relay/jobs/render/blender';
const MAX_SCRIPT = 256 * 1024;
const MAX_BODY = 2 * 1024 * 1024; // JSON escaping may expand source bytes.
const TTL = 24 * 60 * 60 * 1000;
const MAX_JOBS = 32;
const MAX_ARTIFACTS = 64 * 1024 * 1024;
const ITEM = new RegExp(`^${PREFIX}/([0-9a-f-]{36})(?:/(cancel|artifacts/([1-3]|result)))?$`);

function blenderConfigFromEnv(env = process.env) {
  return { enabled: env.AI_MODEL_RELAY_BLENDER_SANDBOX_ENABLED === '1',
    labTrustedPythonOnly: env.AI_MODEL_RELAY_BLENDER_ALLOW_PYTHON === '1',
    dockerExecutable: env.AI_MODEL_RELAY_BLENDER_DOCKER || '', imageId: env.AI_MODEL_RELAY_BLENDER_IMAGE || '',
    optixImageId: env.AI_MODEL_RELAY_BLENDER_OPTIX_IMAGE || '', optixVerified: env.AI_MODEL_RELAY_BLENDER_OPTIX_VERIFIED === '1',
    timeoutMs: env.AI_MODEL_RELAY_BLENDER_TIMEOUT_MS === undefined ? 60000 : Number(env.AI_MODEL_RELAY_BLENDER_TIMEOUT_MS),
    streamTimeoutMs: env.AI_MODEL_RELAY_BLENDER_STREAM_TIMEOUT_MS === undefined ? undefined : Number(env.AI_MODEL_RELAY_BLENDER_STREAM_TIMEOUT_MS),
    artifactRoot: env.AI_MODEL_RELAY_BLENDER_ARTIFACT_ROOT,
    artifactPrivateRootConfirmed: env.AI_MODEL_RELAY_BLENDER_ARTIFACT_PRIVATE_ROOT_CONFIRMED === '1' };
}

function createBlenderRoutes({ config = {}, jobManager, security, requirePairing, uploads, storageBudget, getBlenderSettings = () => relaySettings.settings().blender }) {
  const sandbox = createBlenderSandbox(config);
  const jobs = new Map();
  const keys = new Map();
  let readers = 0, closing = false;
  let storageFault = false;
  let artifactStorePromise;
  let cleanupTimer, cleanupPending = false;
  const downloads = new Set();
  const downloadOpenings = new Set();
  const downloadIdleTimeoutMs = config.downloadIdleTimeoutMs ?? 30000;
  if (!Number.isSafeInteger(downloadIdleTimeoutMs) || downloadIdleTimeoutMs < 1 || downloadIdleTimeoutMs > 600000) throw new Error('Invalid Blender download idle timeout');
  function stopDownload(stream) {
    if (stream.closed) return Promise.resolve();
    return new Promise(resolve => { stream.once('close', resolve); stream.destroy(); });
  }
  function openDownload(request, response) {
    const opening = (async () => {
      const store = await artifactStore();
      if (closing || storageFault || response.destroyed) throw new Error('Download unavailable');
      const stream = await store.openArtifactStream(request);
      downloads.add(stream);
      stream.once('close', () => downloads.delete(stream));
      if (closing || storageFault || response.destroyed) {
        await stopDownload(stream);
        throw new Error('Download unavailable');
      }
      return stream;
    })();
    downloadOpenings.add(opening);
    opening.then(() => downloadOpenings.delete(opening), () => downloadOpenings.delete(opening));
    return opening;
  }
  function currentSettings() {
    const settings = relaySettings.normalizeBlender(getBlenderSettings());
    const effective = relaySettings.blenderEffectiveTimeout(settings.limits.timeout_ms, config.streamTimeoutMs);
    return { ...settings, limits: { ...settings.limits, timeout_ms: effective.timeout_ms }, effective };
  }
  function artifactStore() {
    if (closing) throw new Error('Artifact storage unavailable during shutdown');
    if (!config.artifactRoot || config.artifactPrivateRootConfirmed !== true) throw new Error('Private artifact root required');
    if (!artifactStorePromise) artifactStorePromise = RenderArtifactStore.open({ root: config.artifactRoot, privateRootConfirmed: true, storageBudget, getTtlMs: () => currentSettings().storage.retention_ms, maxTotalBytes: relaySettings.BLENDER_TECHNICAL_LIMITS.artifact_store_max_total_bytes, maxOwnerBytes: relaySettings.BLENDER_TECHNICAL_LIMITS.artifact_store_max_owner_bytes, maxWorkspaceBytes: 40 * 1024 ** 3 + MAX_BODY, maxWorkspaces: 512, maxOwnerWorkspaces: 128, artifactTtlMs: TTL, workspaceTtlMs: TTL }).then(store => {
      if (closing) return store;
      cleanupTimer = setInterval(() => {
        if (closing || cleanupPending) return;
        cleanupPending = true;
        prune();
        store.cleanup().catch(() => {}).finally(() => { cleanupPending = false; });
      }, 60000);
      cleanupTimer.unref();
      return store;
    });
    return artifactStorePromise;
  }
  function prune() {
    const now = Date.now();
    for (const [id, job] of jobs) if (job.finishedAt && now >= (job.expiresAt || job.finishedAt + TTL)) {
      jobs.delete(id); keys.delete(job.key);
    }
  }
  function manifest(job) {
    const active = jobManager.running.get(job.managerId) || jobManager.queue.find(j => j.id === job.managerId);
    return { id: job.id, request_id: job.requestId, status: active ? active.status : job.status,
      status_url: `${PREFIX}/${job.id}`, cancel_url: `${PREFIX}/${job.id}/cancel`,
      ...(job.code ? { code: job.code } : {}),
      ...(job.terminationConfirmed !== undefined ? { termination_confirmed: job.terminationConfirmed } : {}),
      ...(job.limits ? { limits: job.limits } : {}),
      ...(job.requestedBackend ? { requested_backend: job.requestedBackend } : {}),
      // The worker configuration is independent of how a trusted Python scene produced its output.
      ...(job.requestedBackend && job.artifact && (job.status === 'completed' || job.partial) ? { worker_backend: job.requestedBackend } : {}),
      ...(job.progress ? { progress: { ...job.progress } } : {}),
      ...(job.renderStats ? { render_stats: { ...job.renderStats } } : {}),
      ...(job.partial === true ? { partial: true, frame_count: job.frameCount, expected_frame_count: job.expectedFrameCount } : {}),
      artifacts: job.artifact ? [{ index: 'result', mime_type: job.artifact.mime, size_bytes: job.artifact.sizeBytes, sha256: job.artifact.sha256, url: `${PREFIX}/${job.id}/artifacts/result` }] : (job.frames || []).map(f => ({ index: f.index, mime_type: 'image/png', size_bytes: f.data.length, url: `${PREFIX}/${job.id}/artifacts/${f.index}` })) };
  }
  async function handle(req, res, url) {
    const raw = String(req.url || '').split('?')[0];
    if (url.pathname !== PREFIX && !url.pathname.startsWith(PREFIX + '/') && raw !== PREFIX && !raw.startsWith(PREFIX + '/')) return false;
    let origin = '';
    const send = (status, body, extra = {}) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}), ...extra });
      res.end(status === 204 ? undefined : JSON.stringify(body));
    };
    const fail = (status, code) => send(status, { success: false, code });
    res.setHeader('Connection', 'close'); // All rejections close unread request bodies.
    if (url.search || raw !== url.pathname || raw.includes('%') || raw.includes('\\')) { fail(400, 'blender_request_invalid'); return true; }
    if (req.method === 'OPTIONS') {
      origin = security.normalizeOrigin(req.headers.origin || '');
      if (!origin || origin !== req.headers.origin || !security.getPairing(origin)) { origin = ''; fail(403, 'origin_not_paired'); return true; }
      send(204, {}, { 'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Alorbach-Bridge-Token', 'Access-Control-Allow-Private-Network': 'true' }); return true;
    }
    const token = req.headers['x-alorbach-bridge-token'];
    if (typeof token !== 'string' || !token || token.length > 4096 || token.trim() !== token) { fail(403, 'origin_not_paired'); return true; }
    origin = requirePairing(req, res, security);
    if (!origin) return true;
    if (origin !== req.headers.origin) { fail(403, 'origin_not_paired'); return true; }
    if (!config.enabled || closing) { fail(503, 'blender_sandbox_unavailable'); return true; }
    const ownerHash = crypto.createHash('sha256').update(token).digest('hex');
    const ownerKey = `${origin}\n${ownerHash}`;
    prune();
    const match = ITEM.exec(raw);
    if (raw !== PREFIX) {
      const job = match && jobs.get(match[1]);
      if (!job || job.ownerKey !== ownerKey) { fail(404, 'blender_job_not_found'); return true; }
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) { fail(400, 'blender_request_invalid'); return true; }
      if (!match[2] && req.method === 'GET') send(200, { success: true, job: manifest(job), retention_ms: job.retentionMs || TTL });
      else if ((match[2] === 'cancel' && req.method === 'POST') || (!match[2] && req.method === 'DELETE')) {
        const cancelled = jobManager.cancel(job.managerId, { origin, ownerHash });
        // Queued cancellation removes the manager entry synchronously; let its
        // completion handler publish terminal state before building the reply.
        if (cancelled && !jobManager.running.has(job.managerId)) await job.settled;
        send(200, { success: true, cancel_requested: cancelled, job: manifest(job) });
      } else if (match[3] && req.method === 'GET') {
        if (storageFault) { fail(503, 'blender_sandbox_unavailable'); return true; }
        if (match[3] === 'result') {
          if (!job.artifact) fail(404, 'blender_artifact_not_found');
          else {
            let stream;
            try {
              res.setTimeout?.(downloadIdleTimeoutMs, () => { stream?.destroy(); res.destroy(); });
              stream = await openDownload(job.artifact.request, res);
              if (closing || storageFault || res.destroyed) {
                await stopDownload(stream);
                fail(503, 'blender_sandbox_unavailable');
                return true;
              }
              res.writeHead(200, { 'Content-Type': job.artifact.mime, 'Content-Length': job.artifact.sizeBytes, 'Content-Disposition': `attachment; filename="${job.partial ? 'partial-render' : 'render'}.${job.artifact.extension}"`, ...(job.partial ? { 'X-Relay-Partial': 'true', 'X-Relay-Frame-Count': String(job.frameCount) } : {}), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': origin, Vary: 'Origin' });
              await pipeline(stream, res);
            } catch { if (res.headersSent) res.destroy(); else fail(closing || storageFault ? 503 : 404, closing || storageFault ? 'blender_sandbox_unavailable' : 'blender_artifact_not_found'); }
            finally { res.setTimeout?.(0); if (stream) await stopDownload(stream); }
          }
          return true;
        }
        const frame = job.frames?.find(f => f.index === Number(match[3]));
        if (!frame) fail(404, 'blender_artifact_not_found');
        else { res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': frame.data.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': origin, Vary: 'Origin' }); res.end(frame.data); }
      } else fail(405, 'method_not_allowed');
      return true;
    }
    if (req.method !== 'POST') { fail(405, 'method_not_allowed'); return true; }
    if (!sandbox.availability().operational || !currentSettings().effective.timeout_cap_valid) { fail(503, 'blender_sandbox_unavailable'); return true; }
    const length = Number(req.headers['content-length']);
    if (req.headers['content-type'] !== 'application/json' || req.headers['transfer-encoding'] || !Number.isSafeInteger(length) || length < 2 || length > MAX_BODY) { fail(length > MAX_BODY ? 413 : 400, 'blender_request_invalid'); return true; }
    if (readers >= 2) { fail(429, 'blender_admission_full'); return true; }
    readers++;
    let timer;
    try {
      timer = setTimeout(() => req.destroy(), 5000); timer.unref();
      const parts = []; let received = 0;
      for await (const part of req) { received += part.length; if (received > length) throw new Error('invalid'); parts.push(part); }
      clearTimeout(timer);
      if (closing) { fail(503, 'blender_sandbox_unavailable'); return true; }
      if (received !== length) throw new Error('invalid');
      const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !['request_id', 'payload'].includes(k)) || typeof body.request_id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(body.request_id)) throw new Error('invalid');
      const payload = body.payload;
      if (storageBudget) {
        // All configured roots (including non-Blender stores) must recover
        // before a source is pinned or any GPU job is accepted. A 202 must not
        // precede discovering an unavailable shared accounting participant.
        try { await storageBudget.ready(); }
        catch { fail(503, 'blender_stream_storage_unavailable'); return true; }
        // Shutdown can finish while recovery is pending; do not create a late
        // preparing entry, source lease or scheduler job after it returns.
        if (closing) { fail(503, 'blender_sandbox_unavailable'); return true; }
      }
      // Take the administrator's settings once at admission. Queued jobs retain
      // this immutable snapshot when subsequent settings changes are saved.
      const limits = Object.freeze({ ...currentSettings().limits });
      const retentionMs = currentSettings().storage.retention_ms;
      if (payload?.upload_id !== undefined) {
        const normalized = validateStreamSettings(payload, { max_frames: relaySettings.BLENDER_TECHNICAL_LIMITS.max_frames });
        if (!normalized) throw new Error('invalid');
        if (normalized.backend === 'optix' && sandbox.availability().optix === 'unavailable') { fail(503, 'blender_optix_unavailable'); return true; }
        if (!uploads?.pin || !config.artifactRoot || config.artifactPrivateRootConfirmed !== true) { fail(503, 'blender_stream_storage_unavailable'); return true; }
        const hash = crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
        const key = `${ownerKey}\n${body.request_id}`;
        const existing = jobs.get(keys.get(key));
        if (existing) {
          if (existing.hash !== hash) fail(409, 'blender_idempotency_conflict');
          else {
            await existing.prepared;
            if (closing) fail(503, 'blender_sandbox_unavailable');
            else if (existing.admissionFailure) fail(existing.admissionFailure.status, existing.admissionFailure.code);
            else send(202, { success: true, job: manifest(existing), replayed: true });
          }
          return true;
        }
        if (storageFault) { fail(503, 'blender_sandbox_unavailable'); return true; }
        if (Math.floor((normalized.frame_end - normalized.frame_start) / normalized.frame_step) + 1 > limits.max_frames) throw new Error('invalid');
        if (Array.from(jobs.values()).filter(j => !j.finishedAt).length >= MAX_JOBS || jobs.size >= 4096 || Array.from(jobs.values()).filter(j => j.ownerKey === ownerKey && !j.finishedAt).length >= 4) { fail(429, 'blender_queue_full'); return true; }
        // Insert before async disk/lease operations so concurrent retries see it.
        const id = crypto.randomUUID();
        let preparationDone;
        const totalFrames = Math.floor((normalized.frame_end - normalized.frame_start) / normalized.frame_step) + 1;
        const pngOnly = normalized.output_format === 'png_zip';
        const job = { id, ownerKey, ownerHash, key, hash, limits, retentionMs, requestId: body.request_id, requestedBackend: normalized.backend, status: 'preparing', progress: { frames_rendered: pngOnly ? 0 : null, total_frames: totalFrames, percent: pngOnly ? 0 : null }, prepared: new Promise(resolve => { preparationDone = resolve; }) };
        jobs.set(id, job); keys.set(key, id);
        let lease, store, request;
        try {
          lease = await uploads.pin({ id: normalized.upload_id, origin, token });
          if (closing || storageFault) { job.admissionFailure = { status: 503, code: 'blender_sandbox_unavailable' }; fail(503, 'blender_sandbox_unavailable'); return true; }
          if (!Number.isSafeInteger(lease.sizeBytes) || lease.sizeBytes < 1 || lease.sizeBytes > limits.max_input_bytes || (normalized.input_type === 'python' && lease.sizeBytes > 256 * 1024 ** 2)) { job.admissionFailure = { status: 413, code: 'blender_input_limit' }; fail(413, 'blender_input_limit'); return true; }
          store = await artifactStore();
          // A small immutable settings record is the artifact workspace input;
          // uploaded scene bytes stay in their already-quota-reserved upload store.
          const control = Buffer.from(JSON.stringify(normalized));
          if (closing || storageFault) { job.admissionFailure = { status: 503, code: 'blender_sandbox_unavailable' }; fail(503, 'blender_sandbox_unavailable'); return true; }
          const pinned = lease;
          const admitted = jobManager.enqueue({ requestId: id, type: 'render', model: `blender-${normalized.backend}-sandbox`, provider: 'local-blender', resource: 'gpu', origin, ownerHash }, async session => {
            let worker, source, input, mayHaveContainer = false, terminationConfirmed = true;
            const reportProgress = frames => {
              if (session.signal?.aborted || (job.progress.frames_rendered !== null && frames <= job.progress.frames_rendered)) return;
              const percent = Math.floor(frames * 100 / totalFrames);
              job.progress = { frames_rendered: frames, total_frames: totalFrames, percent };
              session.setProgress?.(percent);
            };
            const output = new PassThrough({ highWaterMark: 65536 });
            output.on('error', () => {});
            let publishing, validationStream, repackedStream, verifierUnconfirmed = false, streamResult, frameCount;
            try {
              // Reserve before starting Docker, after admission: the store's
              // serialized writer must not delay other jobs' 202 responses.
              await store.cleanup();
              // The upload lease pins an immutable size; output reservation is
              // bounded separately. The shared ledger charges the upload once,
              // plus this workspace's control bytes and maximum output.
              const diskBudget = pinned.sizeBytes + control.length + limits.max_output_bytes;
              if (diskBudget > relaySettings.BLENDER_TECHNICAL_LIMITS.max_disk_bytes_per_job) throw Object.assign(new Error('job disk budget exceeded'), { code: 'LIMIT_EXCEEDED' });
              const disk = await fs.statfs(config.artifactRoot, { bigint: true });
              if (disk.bavail * disk.bsize < BigInt(limits.max_output_bytes + control.length)) throw Object.assign(new Error('insufficient disk space'), { code: 'LIMIT_EXCEEDED' });
              const reservation = await store.reserve({ owner: hashOwner(ownerKey), jobId: id, inputs: [{ sizeBytes: control.length, sha256: crypto.createHash('sha256').update(control).digest('hex') }], maxOutputBytes: limits.max_output_bytes, retentionMs: job.retentionMs });
              request = { id: reservation.id, owner: hashOwner(ownerKey), jobId: id };
              await store.writeInput(request, 0, Readable.from([control]));
              worker = await store.acquireWorker(request);
              source = await pinned.open();
              const header = Buffer.alloc(8); header.writeBigUInt64BE(BigInt(pinned.sizeBytes));
              input = Readable.from((async function* () { yield header; yield* source; })(), { objectMode: false });
              if (pngOnly) {
                repackedStream = repackPartialPngZip(output, normalized, { ...limits, on_frame(report) {
                  reportProgress(report.frame_count);
                }, on_complete(report) {
                  const expected = Math.floor((normalized.frame_end - normalized.frame_start) / normalized.frame_step) + 1;
                  if (!streamResult || session.signal?.aborted || streamResult.termination_confirmed !== true ||
                    !(streamResult.success ? report.input_complete && report.frame_count === expected : streamResult.code === 'blender_timeout')) {
                    throw Object.assign(new Error('Artifact completion was not authorized'), { code: 'BLENDER_ARTIFACT_INVALID' });
                  }
                  frameCount = report.frame_count;
                } });
                // A second strict pass validates every generated PNG entry and
                // requires a complete matching ZIP directory/end before the
                // store may commit its private .pending file. No raw spool.
                validationStream = repackPartialPngZip(repackedStream, normalized, { ...limits, complete_only: true });
              } else validationStream = validatedArtifactStream(output, normalized, async (settings, videoInput) => {
                const result = await sandbox.verifyVideo(settings, videoInput, session.signal, limits);
                if (result.termination_confirmed === false) verifierUnconfirmed = true;
                return result;
              }, limits);
              publishing = store.publishOutput(request, worker, { stream: validationStream });
              publishing.catch(() => output.destroy(new Error('artifact-write-failed')));
              mayHaveContainer = true;
              terminationConfirmed = false;
              let result = await sandbox.runStream(normalized, session, input, output, limits, (frames, stats) => {
                job.renderStats = stats;
                if (!pngOnly) reportProgress(frames);
              });
              streamResult = result;
              terminationConfirmed = result.termination_confirmed === true;
              const eligiblePartial = pngOnly && result.code === 'blender_timeout' && terminationConfirmed && !session.signal?.aborted;
              if (!result.success && !eligiblePartial) output.destroy(new Error(result.code)); else output.end();
              let published;
              try { published = await publishing; } catch {
                if (verifierUnconfirmed) { worker = null; return { success: false, code: 'blender_verifier_termination_unconfirmed', termination_confirmed: false }; }
                if (result.success) return { success: false, code: 'blender_artifact_invalid', termination_confirmed: true };
              }
              if (result.success) {
                job.artifact = { request, mime: normalized.output_format === 'mp4' ? 'video/mp4' : 'application/zip', extension: normalized.output_format === 'mp4' ? 'mp4' : 'zip', expiresAt: published.expiresAt, ...published.output };
                reportProgress(totalFrames);
              }
              else if (eligiblePartial && published && frameCount >= 1 && !session.signal?.aborted) {
                job.pendingPartialArtifact = { request, mime: 'application/zip', extension: 'zip', expiresAt: published.expiresAt, ...published.output };
                result = { ...result, partial: true, frame_count: frameCount, expected_frame_count: Math.floor((normalized.frame_end - normalized.frame_start) / normalized.frame_step) + 1 };
              }
              if (result.termination_confirmed === false) worker = null; // Preserve store's active-worker quarantine.
              return result;
            } catch (error) {
              // Storage preparation has not started any Docker process. A
              // failure here is safe to release from the strict GPU lane.
              // Once runStream might have started, uncertainty fails closed.
              if (mayHaveContainer && !terminationConfirmed) worker = null;
              return { success: false, code: mayHaveContainer && !terminationConfirmed ? 'blender_termination_unconfirmed' : error.code === 'LIMIT_EXCEEDED' ? 'blender_artifact_quota' : 'blender_preparation_failed', termination_confirmed: !mayHaveContainer || terminationConfirmed };
            } finally {
              output.destroy(); validationStream?.destroy(); repackedStream?.destroy(); input?.destroy(); source?.destroy();
              if (publishing) await publishing.catch(() => {});
              if (worker) {
                try { await store.releaseWorker(request, worker); }
                catch { storageFault = true; job.artifact = null; return { success: false, code: 'blender_storage_cleanup_unconfirmed', termination_confirmed: terminationConfirmed }; }
              }
            }
          });
          job.managerId = admitted.id; job.status = 'queued';
          job.settled = admitted.promise.then(async result => {
            job.status = result.quarantined ? 'quarantined' : result.category === 'cancelled' ? 'cancelled' : result.success ? 'completed' : 'failed';
            job.code = result.code; job.terminationConfirmed = result.termination_confirmed;
            if (result.partial === true && !result.success && result.code === 'blender_timeout' && result.category !== 'cancelled' && !result.quarantined && result.termination_confirmed === true && job.pendingPartialArtifact) {
              job.partial = true; job.frameCount = result.frame_count; job.expectedFrameCount = result.expected_frame_count;
              job.artifact = job.pendingPartialArtifact;
            }
            delete job.pendingPartialArtifact;
            if (!result.quarantined) { job.finishedAt = Date.now(); job.expiresAt = job.artifact?.expiresAt || job.finishedAt + job.retentionMs; }
            if (request && !result.success && !job.partial && !result.quarantined && result.termination_confirmed !== false) await store.remove(request);
          }, () => { job.status = 'failed'; job.code = 'blender_internal_error'; job.finishedAt = Date.now(); job.expiresAt = job.finishedAt + job.retentionMs; }).finally(() => pinned.release()).catch(() => {
            storageFault = true;
            if (job.status !== 'quarantined') { job.status = 'failed'; job.code = 'blender_storage_cleanup_unconfirmed'; job.artifact = null; }
          });
          lease = null;
          send(202, { success: true, job: manifest(job), retention_ms: job.retentionMs || TTL });
        } catch (error) {
          job.admissionFailure = { status: error.code === 'NOT_FOUND' ? 404 : error.code === 'UPLOAD_INCOMPLETE' ? 409 : error.code === 'LIMIT_EXCEEDED' ? 429 : 503, code: error.code === 'NOT_FOUND' ? 'blender_upload_not_found' : 'blender_stream_storage_unavailable' };
          fail(job.admissionFailure.status, job.admissionFailure.code);
        } finally {
          try {
            if (!job.managerId) {
              if (lease) await lease.release();
              jobs.delete(id); keys.delete(key);
              if (request) await store.remove(request);
            }
          } catch { storageFault = true; }
          finally { preparationDone(); }
        }
        return true;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(k => !['script', 'frames', 'size', 'samples', 'backend'].includes(k)) || typeof payload.script !== 'string' || !payload.script || Buffer.byteLength(payload.script) > MAX_SCRIPT || payload.script.includes('\0')) throw new Error('invalid');
      const { frames = 1, size = 256, samples = 8, backend = 'cuda' } = payload;
      if (backend !== 'cuda' || !Number.isInteger(frames) || frames < 1 || frames > 3 || !Number.isInteger(size) || size < 64 || size > 512 || !Number.isInteger(samples) || samples < 1 || samples > 32) throw new Error('invalid');
      const normalized = { script: payload.script, frames, size, samples, backend };
      const hash = crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
      const key = `${ownerKey}\n${body.request_id}`;
      const existing = jobs.get(keys.get(key));
      if (existing) { if (existing.hash !== hash) fail(409, 'blender_idempotency_conflict'); else send(202, { success: true, job: manifest(existing), replayed: true }); return true; }
      if (storageFault) { fail(503, 'blender_sandbox_unavailable'); return true; }
      if (frames > limits.max_frames) throw new Error('invalid');
      if (Array.from(jobs.values()).filter(j => !j.finishedAt).length >= MAX_JOBS || jobs.size >= 4096 || Array.from(jobs.values()).filter(j => j.ownerKey === ownerKey && !j.finishedAt).length >= 4) { fail(429, 'blender_queue_full'); return true; }
      const frameReservation = frames * 2 * 1024 ** 2;
      const retainedFrameBytes = Array.from(jobs.values()).reduce((n, j) => n + (j.frameReservation || 0) + (j.frames || []).reduce((s, f) => s + f.data.length, 0), 0);
      if (retainedFrameBytes + frameReservation > MAX_ARTIFACTS) { fail(429, 'blender_artifact_quota'); return true; }
      const id = crypto.randomUUID();
      const job = { id, ownerKey, ownerHash, key, hash, limits, retentionMs, frameReservation, requestId: body.request_id, status: 'queued' };
      // Store source only inside the queue closure; no script/stdout in status logs.
      let source = Buffer.from(payload.script);
      if (closing) { fail(503, 'blender_sandbox_unavailable'); return true; }
      const admitted = jobManager.enqueue({ requestId: id, type: 'render', model: 'blender-cuda-sandbox', provider: 'local-blender', resource: 'gpu', origin, ownerHash }, async session => {
        try { return await sandbox.run({ workspace_id: id, frames, size, samples, backend }, session, async () => Readable.from([source]), limits); }
        finally { source = null; }
      });
      job.managerId = admitted.id;
      jobs.set(id, job); keys.set(key, id);
      job.settled = admitted.promise.then(result => {
        source = null;
        job.frameReservation = 0;
        job.status = result.quarantined ? 'quarantined' : result.category === 'cancelled' ? 'cancelled' : result.success ? 'completed' : 'failed';
        job.code = result.code; job.terminationConfirmed = result.termination_confirmed;
        // Quarantine remains visible and occupies its manager reservation.
        if (!result.quarantined) { job.finishedAt = Date.now(); job.expiresAt = job.artifact?.expiresAt || job.finishedAt + job.retentionMs; }
        if (result.success && Array.isArray(result.frames)) {
          job.frames = result.frames;
        }
      }, () => { source = null; job.frameReservation = 0; job.status = 'failed'; job.code = 'blender_internal_error'; job.finishedAt = Date.now(); job.expiresAt = job.finishedAt + job.retentionMs; });
      send(202, { success: true, job: manifest(job), retention_ms: job.retentionMs || TTL });
    } catch { if (!res.destroyed && !res.writableEnded) fail(400, 'blender_request_invalid'); }
    finally { clearTimeout(timer); readers--; }
    return true;
  }
  let closePromise;
  function close() {
    if (!closePromise) {
      closing = true;
      clearInterval(cleanupTimer);
      const pending = Array.from(jobs.values());
      for (const job of pending) if (job.managerId) jobManager.cancel(job.managerId, { origin: job.ownerKey.split('\n')[0], ownerHash: job.ownerHash });
      closePromise = Promise.all(pending.map(job => job.prepared)).then(() => Promise.all(pending.map(job => job.settled))).then(async () => {
        // A stream may be acquired asynchronously after shutdown begins. Keep
        // the root lock until every such opening has registered or drained it.
        await Promise.allSettled([...downloadOpenings]);
        await Promise.all(Array.from(downloads, stream => new Promise(resolve => {
          if (stream.closed) { downloads.delete(stream); resolve(); return; }
          stream.once('close', resolve); stream.destroy();
        })));
        if (storageFault) throw new Error('Blender storage lease cleanup is unconfirmed; shutdown is not ready.');
        if (pending.some(job => job.status === 'quarantined')) throw new Error('Blender container termination is unconfirmed; shutdown is not ready.');
        if (artifactStorePromise) await (await artifactStorePromise).close();
      });
    }
    return closePromise;
  }
  function availability() {
    const enabled = config.enabled === true;
    const configured = !!uploads?.pin && !!config.artifactRoot && config.artifactPrivateRootConfirmed === true;
    const sandboxAvailability = sandbox.availability();
    const settings = currentSettings();
    return { enabled, ...sandboxAvailability, process_local_only: true,
      optix: enabled && configured && !storageFault && !closing && settings.effective.timeout_cap_valid ? sandboxAvailability.optix : 'unavailable',
      settings, technical_limits: { ...relaySettings.BLENDER_TECHNICAL_LIMITS, upload_and_artifact_quotas_shared: !!storageBudget },
      ...(storageBudget ? { storage: { ...storageBudget.snapshot(), retention_ms: settings.storage.retention_ms } } : {}),
      streaming: { configured, ...settings.limits, max_dimension: 3840, max_pixels: 8294400, container_tmpfs_output_bytes: 768 * 1024 ** 2 } };
  }
  return { handle, close, availability, initializeStorage: () => config.artifactRoot && config.artifactPrivateRootConfirmed === true ? artifactStore() : Promise.resolve() };
}
module.exports = { createBlenderRoutes, blenderConfigFromEnv };
function hashOwner(ownerKey) { return crypto.createHash('sha256').update(ownerKey).digest('hex'); }

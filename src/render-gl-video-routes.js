'use strict';

const crypto = require('crypto');
const { statfs } = require('fs/promises');
const { PassThrough, Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { RenderArtifactStore } = require('./render-artifact-store');
const { validateGlVideoPayload, MAX_INPUT_BYTES, WGL_MAX_INPUT_BYTES, MAX_OUTPUT_BYTES } = require('./render-gl-video-sandbox');
const { WGL_CAPABILITIES } = require('./gl-video-options');

const PREFIX = '/v1/relay/jobs/render/gl-video';
const ITEM = new RegExp(`^${PREFIX}/([0-9a-f-]{36})(?:/(cancel|artifacts|artifacts/result))?$`);
const MAX_BODY = 64 * 1024;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_WORKSPACES = 512;
const MAX_OWNER_WORKSPACES = 128;
const MAX_ACTIVE_JOBS = 32;
const MAX_ACTIVE_OWNER_JOBS = 4;
const MAX_LOG_LINES = 200;
const MAX_LOG_BYTES = 16 * 1024;

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const pairingKey = (origin, token) => `${origin}\n${sha256(token)}`;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function canonicalJson(value) {
  return JSON.stringify(value, (key, member) => {
    if (typeof member === 'number' && !Number.isFinite(member)) throw new Error('Invalid JSON number');
    if (!isObject(member)) return member;
    return Object.fromEntries(Object.keys(member).sort().map(name => [name, member[name]]));
  });
}

function parseRange(value, length) {
  const match = typeof value === 'string' && /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const size = BigInt(length);
  if (!match[1]) {
    const suffix = BigInt(match[2]);
    if (suffix === 0n) return null;
    return { start: suffix >= size ? 0 : Number(size - suffix), end: length - 1 };
  }
  const start = BigInt(match[1]);
  const end = match[2] ? BigInt(match[2]) : size - 1n;
  if (start >= size || end < start) return null;
  return { start: Number(start), end: end >= size ? length - 1 : Number(end) };
}

function stopDownload(stream) {
  if (stream.closed) return Promise.resolve();
  return new Promise(resolve => {
    stream.once('close', resolve);
    stream.destroy();
  });
}

function printable(value, maxLength) {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, maxLength) : '';
}

function failureLogTail(lines) {
  if (!Array.isArray(lines)) return [];
  const tail = [];
  let bytes = 0;
  for (const rawLine of lines.slice(-MAX_LOG_LINES).reverse()) {
    const line = printable(rawLine, 512);
    if (!line.trim()) continue;
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > MAX_LOG_BYTES) break;
    tail.push(line);
  }
  return tail.reverse();
}

function createGlVideoRoutes({ config = {}, sandbox, jobManager, security, requirePairing, uploads, storageBudget }) {
  const enabled = config.enabled === true;
  const native = config.backend === 'wgl';
  const maxInputBytes = native ? WGL_MAX_INPUT_BYTES : MAX_INPUT_BYTES;
  const storageConfigured = enabled && !!config.artifactRoot && config.artifactPrivateRootConfirmed === true;
  const configured = storageConfigured && !!uploads?.pin;
  const jobs = new Map();
  const idempotency = new Map();
  const downloads = new Set();
  const downloadOpenings = new Set();
  let readers = 0;
  let closing = false;
  let quarantined = false;
  let storageFault = false;
  let storePromise;
  let closePromise;
  let cleanupTimer;
  let cleanupPending = false;

  function prune() {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (job.expiresAt !== undefined && job.expiresAt <= now) {
        jobs.delete(id);
        idempotency.delete(job.key);
      }
    }
  }

  function initializeStorage() {
    if (!storageConfigured) return Promise.resolve();
    if (closing) return Promise.reject(new Error('GL video storage is shutting down'));
    if (!storePromise) {
      storePromise = RenderArtifactStore.open({
        root: config.artifactRoot,
        privateRootConfirmed: true,
        storageBudget,
        maxWorkspaceBytes: MAX_OUTPUT_BYTES + MAX_BODY,
        maxWorkspaces: MAX_WORKSPACES,
        maxOwnerWorkspaces: MAX_OWNER_WORKSPACES,
        artifactTtlMs: RETENTION_MS,
        workspaceTtlMs: RETENTION_MS,
      }).then(store => {
        if (!closing) {
          cleanupTimer = setInterval(async () => {
            if (closing || cleanupPending) return;
            cleanupPending = true;
            prune();
            try { await store.cleanup(); }
            catch { storageFault = true; }
            finally { cleanupPending = false; }
          }, 60000);
          cleanupTimer.unref();
        }
        return store;
      }, error => {
        storageFault = true;
        throw error;
      });
    }
    return storePromise;
  }

  function availability() {
    const state = sandbox?.availability();
    const workerQuarantined = quarantined || state?.quarantined === true;
    const operational = configured && !closing && !storageFault && state?.operational === true && !workerQuarantined;
    const projectShaders = native && config.allowProjectShaders === true && operational;
    return {
      enabled,
      configured,
      operational,
      quarantined: enabled && workerQuarantined,
      backend: native ? 'wgl' : 'egl',
      project_shaders: projectShaders,
      post_fragment_shader: projectShaders,
      ...(native ? { shader: 'ambient-v1', input_protocol: 'wgl-plan', ...WGL_CAPABILITIES } : {}),
      process_local_only: true,
      streaming: { configured, max_width: 3840, max_height: 2160, max_fps: 60, max_duration_sec: native ? 600 : 7200,
        max_timeout_sec: 7200, max_input_bytes: maxInputBytes, max_output_bytes: MAX_OUTPUT_BYTES,
        output_formats: native ? ['mp4'] : ['mp4', 'segments_zip'], retention_ms: RETENTION_MS,
        max_workspaces: MAX_WORKSPACES, max_owner_workspaces: MAX_OWNER_WORKSPACES },
      ...(storageBudget ? { storage: { ...storageBudget.snapshot(), retention_ms: RETENTION_MS } } : {}),
    };
  }

  function quota(store, ownerKey) {
    return {
      ...store.quota(sha256(ownerKey)),
      ...(storageBudget ? { shared_storage: storageBudget.snapshot() } : {}),
      max_output_bytes: MAX_OUTPUT_BYTES,
    };
  }

  async function capabilities(origin, token) {
    if (!configured || closing || storageFault) return availability();
    try {
      await storageBudget?.ready();
      const store = await initializeStorage();
      return { ...availability(), artifact_quota: quota(store, pairingKey(origin, token)) };
    } catch {
      return { ...availability(), operational: false, project_shaders: false, post_fragment_shader: false, artifact_quota: null };
    }
  }

  function quotaError(store, ownerKey, required, freeBytes) {
    const snapshot = quota(store, ownerKey);
    const describe = scope => `${scope.used_bytes}/${scope.max_bytes} bytes, ${scope.used_count}/${scope.max_count} slots`;
    const shared = snapshot.shared_storage;
    const message = `GL video quota (used/limit): total ${describe(snapshot.total)}, bot ${describe(snapshot.bot)}` +
      (shared ? `, shared storage ${shared.reserved_bytes}/${shared.max_total_bytes} bytes` : '') +
      (freeBytes !== undefined ? `, disk free ${freeBytes} bytes` : '') + `. Job requires ${required} bytes and one slot.`;
    return { message, artifact_quota: snapshot, required_bytes: required };
  }

  function manifest(job) {
    const active = jobManager.running.get(job.managerId) || jobManager.queue.find(entry => entry.id === job.managerId);
    const artifact = job.artifact;
    const elapsed = job.startedAt === undefined ? 0 : (job.stoppedAt ?? performance.now()) - job.startedAt;
    return {
      id: job.id, request_id: job.requestId, status: active?.status || job.status,
      ...(native ? { shader: job.custom ? 'project' : 'ambient-v1', plan_version: job.planVersion } : {}),
      ...(job.postPass ? { post_processing: true } : {}),
      backend: native ? 'wgl' : 'egl',
      status_url: `${PREFIX}/${job.id}`, cancel_url: `${PREFIX}/${job.id}/cancel`,
      progress: job.progress, fps: job.fps, elapsed_seconds: Math.floor(elapsed) / 1000, gpu_renderer: job.gpuRenderer,
      ...(job.code ? { code: job.code } : {}),
      ...job.quotaError,
      ...(job.artifactsDeleted ? { artifacts_deleted: true } : {}),
      ...(job.benchmark ? { benchmark: job.benchmark } : {}),
      ...(job.projectBenchmark ? { project_benchmark: job.projectBenchmark } : {}),
      ...(job.terminationConfirmed === undefined ? {} : { termination_confirmed: job.terminationConfirmed }),
      ...(job.logTail ? { log_tail: job.logTail } : {}),
      artifacts: artifact ? [{ index: 'result', mime_type: artifact.mime, size_bytes: artifact.sizeBytes,
        sha256: artifact.sha256, url: `${PREFIX}/${job.id}/artifacts/result` }] : [],
    };
  }

  async function run(job, session, store, lease, payload, control) {
    job.status = 'running';
    job.startedAt = performance.now();
    const output = new PassThrough({ highWaterMark: 65536 });
    output.on('error', () => {});
    let input;
    let worker;
    let publishing;
    let terminationConfirmed = true;
    let result;
    const updateProgress = report => {
      if (session.signal.aborted || !report) return;
      if (Number.isFinite(report.progress) && report.progress >= job.progress && report.progress <= 1) {
        job.progress = report.progress;
        session.setProgress(report.progress * 100);
      }
      if (Number.isFinite(report.fps) && report.fps >= 0) job.fps = report.fps;
      if (report.gpu_renderer) job.gpuRenderer = printable(report.gpu_renderer, 256) || job.gpuRenderer;
    };
    try {
      const disk = await statfs(config.artifactRoot, { bigint: true });
      if (disk.bavail * disk.bsize < BigInt(MAX_OUTPUT_BYTES + control.length)) {
        throw Object.assign(new Error('Insufficient disk space for artifact reservation'), {
          code: 'LIMIT_EXCEEDED', freeBytes: disk.bavail * disk.bsize });
      }
      if (!storageBudget) await store.cleanup();
      const owner = sha256(job.ownerKey);
      const reserved = await store.reserve({ owner, jobId: job.id, inputs: [{ sizeBytes: control.length, sha256: sha256(control) }],
        maxOutputBytes: MAX_OUTPUT_BYTES, retentionMs: RETENTION_MS });
      const request = job.artifactRequest = { id: reserved.id, owner, jobId: job.id };
      await store.writeInput(request, 0, Readable.from([control]));
      if (session.signal.aborted) return { success: false, code: 'gl_video_cancelled', termination_confirmed: true };
      worker = await store.acquireWorker(request);
      input = await lease.open();
      input.on('error', () => {});
      if (session.signal.aborted) return { success: false, code: 'gl_video_cancelled', termination_confirmed: true };
      publishing = store.publishOutput(request, worker, { stream: output });
      publishing.catch(error => output.destroy(error));

      terminationConfirmed = false;
      result = await sandbox.runStream(payload, session, input, output, updateProgress,
        payload.audio_copy ? { open: () => lease.open(), size: lease.sizeBytes } : undefined);
      terminationConfirmed = result?.termination_confirmed === true;
      if (result?.gpu_renderer) job.gpuRenderer = printable(result.gpu_renderer, 256) || job.gpuRenderer;
      if (!result?.success || !terminationConfirmed || session.signal.aborted) {
        output.destroy();
        job.workerLogTail = failureLogTail(result?.log_tail);
        return { success: false, code: result?.code || 'gl_video_render_failed', termination_confirmed: terminationConfirmed };
      }
      output.end();
      const published = await publishing;
      const mp4 = payload.output_format === 'mp4';
      job.pendingArtifact = { mime: mp4 ? 'video/mp4' : 'application/zip', extension: mp4 ? 'mp4' : 'zip',
        expiresAt: published.expiresAt, ...published.output };
      return { success: true, termination_confirmed: true, benchmark: printable(result.benchmark, 512),
        project_benchmark: printable(result.project_benchmark, 512) };
    } catch (error) {
      const code = !terminationConfirmed ? 'gl_video_termination_unconfirmed'
        : error.code === 'LIMIT_EXCEEDED' ? 'gl_video_artifact_quota'
          : result?.success ? 'gl_video_artifact_write_failed' : 'gl_video_preparation_failed';
      if (code === 'gl_video_artifact_quota') {
        job.quotaError = quotaError(store, job.ownerKey, MAX_OUTPUT_BYTES + control.length, error.freeBytes);
      }
      return { success: false, code, termination_confirmed: terminationConfirmed };
    } finally {
      output.destroy();
      input?.destroy();
      if (publishing) await publishing.catch(() => {});
      job.stoppedAt = performance.now();
      // The persisted worker marker blocks recovery after a crash when the
      // sandbox never proved its container had stopped.
      if (!terminationConfirmed) quarantined = true;
      if (worker && terminationConfirmed) {
        try { await store.releaseWorker(job.artifactRequest, worker); }
        catch {
          storageFault = true;
          return { success: false, code: 'gl_video_storage_cleanup_unconfirmed', termination_confirmed: true };
        }
      }
    }
  }

  async function settle(job, result, store, lease) {
    try {
      if (!result.success && !result.quarantined && result.termination_confirmed === true && job.artifactRequest) {
        await store.remove(job.artifactRequest);
      }
    } catch {
      storageFault = true;
      result = { ...result, success: false, code: 'gl_video_storage_cleanup_unconfirmed' };
    } finally {
      try { await lease.release(); }
      catch {
        storageFault = true;
        if (!result.quarantined) result = { ...result, success: false, code: 'gl_video_storage_cleanup_unconfirmed' };
      }
    }
    job.status = result.quarantined ? 'quarantined' : result.category === 'cancelled' ? 'cancelled' : result.success ? 'completed' : 'failed';
    job.code = result.code;
    job.terminationConfirmed = result.termination_confirmed;
    if (result.success) {
      job.artifact = job.pendingArtifact;
      job.progress = 1;
      job.benchmark = result.benchmark;
      job.projectBenchmark = result.project_benchmark;
    } else {
      job.logTail = job.workerLogTail || [];
      if (job.code === 'gl_video_render_failed' && !job.logTail.length) {
        job.logTail = ['Render worker failed without emitting diagnostics.'];
      }
      if (job.quotaError) job.logTail = [job.quotaError.message];
    }
    delete job.pendingArtifact;
    delete job.workerLogTail;
    if (!result.quarantined) job.expiresAt = job.artifact?.expiresAt ?? Date.now() + RETENTION_MS;
  }

  async function admit(body, owner, token, send, fail) {
    if (!isObject(body) || Object.keys(body).some(key => key !== 'request_id' && key !== 'payload') ||
      typeof body.request_id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(body.request_id)) throw new Error('Invalid request');
    const payload = validateGlVideoPayload(body.payload, native);
    if (!payload) throw new Error('Invalid payload');
    const control = Buffer.from(canonicalJson(payload));
    if (control.length > MAX_BODY) { fail(413, 'gl_video_request_invalid'); return; }
    const key = `${owner.ownerKey}\n${body.request_id}`;
    const hash = sha256(control);
    const existing = idempotency.get(key);
    if (existing) {
      if (existing.hash !== hash) { fail(409, 'gl_video_idempotency_conflict'); return; }
      await existing.prepared;
      if (closing) fail(503, 'gl_video_unavailable');
      else if (existing.admissionFailure) fail(...existing.admissionFailure);
      else send(202, { success: true, job: manifest(existing), replayed: true, retention_ms: RETENTION_MS });
      return;
    }
    if (!availability().operational) { fail(503, 'gl_video_unavailable'); return; }
    if (payload.fragment_shader && !availability().project_shaders) { fail(503, 'gl_video_project_shaders_disabled'); return; }
    const retained = [...jobs.values()];
    const owned = retained.filter(job => job.ownerKey === owner.ownerKey);
    // Keep idempotency records after release without consuming an artifact slot.
    if (retained.length >= 4 * MAX_WORKSPACES || owned.length >= 4 * MAX_OWNER_WORKSPACES ||
      retained.filter(job => job.expiresAt === undefined).length >= MAX_ACTIVE_JOBS ||
      owned.filter(job => job.expiresAt === undefined).length >= MAX_ACTIVE_OWNER_JOBS) {
      fail(429, 'gl_video_queue_full');
      return;
    }
    let preparationDone;
    const job = { ...owner, key, hash, id: crypto.randomUUID(), requestId: body.request_id, status: 'preparing', custom: !!payload.fragment_shader,
      planVersion: payload.plan_version ?? 1,
      postPass: !!payload.post_fragment_shader,
      progress: 0, fps: null, gpuRenderer: null, prepared: new Promise(resolve => { preparationDone = resolve; }) };
    jobs.set(job.id, job);
    idempotency.set(key, job);
    let lease, store;
    try {
      if (storageBudget) {
        try { await storageBudget.ready(); }
        catch { storageFault = true; job.admissionFailure = [503, 'gl_video_storage_unavailable']; return; }
      }
      store = await initializeStorage();
      if (!availability().operational) { job.admissionFailure = [503, 'gl_video_unavailable']; return; }
      lease = await uploads.pin({ id: payload.upload_id, origin: owner.origin, token });
      if (!availability().operational) { job.admissionFailure = [503, 'gl_video_unavailable']; return; }
      if (!Number.isSafeInteger(lease.sizeBytes) || lease.sizeBytes < 1 || lease.sizeBytes > maxInputBytes) {
        job.admissionFailure = [413, 'gl_video_input_limit'];
        return;
      }
      const pinned = lease;
      const admitted = jobManager.enqueue({ requestId: job.id, type: 'render', model: 'gl-video-sandbox',
        provider: 'local-gl-video', resource: 'gpu', origin: owner.origin, ownerHash: owner.ownerHash },
      session => run(job, session, store, pinned, payload, control));
      job.managerId = admitted.id;
      job.status = 'queued';
      job.settled = admitted.promise.then(
        result => settle(job, result, store, pinned),
        () => settle(job, { success: false, code: 'gl_video_internal_error' }, store, pinned)
      );
      lease = null;
      send(202, { success: true, job: manifest(job), retention_ms: RETENTION_MS });
    } catch (error) {
      if (error.code === 'NOT_FOUND' || error.code === 'UPLOAD_EXPIRED') job.admissionFailure = [404, 'gl_video_upload_not_found'];
      else if (error.code === 'UPLOAD_INCOMPLETE') job.admissionFailure = [409, 'gl_video_upload_incomplete'];
      else if (error.code === 'LIMIT_EXCEEDED' && store) job.admissionFailure = [429, 'gl_video_artifact_quota', {},
        quotaError(store, owner.ownerKey, MAX_OUTPUT_BYTES + control.length)];
      else job.admissionFailure = [503, 'gl_video_storage_unavailable'];
    } finally {
      if (!job.managerId) {
        try { if (lease) await lease.release(); }
        catch { storageFault = true; job.admissionFailure = [503, 'gl_video_storage_unavailable']; }
        jobs.delete(job.id);
        idempotency.delete(key);
      }
      preparationDone();
      if (job.admissionFailure) fail(...job.admissionFailure);
    }
  }

  function openDownload(request, range, response) {
    const opening = (async () => {
      const store = await initializeStorage();
      if (closing || storageFault || response.destroyed) throw new Error('Download unavailable');
      const stream = await store.openArtifactStream(request, range);
      stream.on('error', () => {});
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

  async function download(req, res, job, headers, fail) {
    if (storageFault) { fail(503, 'gl_video_storage_unavailable'); return; }
    const artifact = job.artifact;
    if (!artifact) { fail(404, 'gl_video_artifact_not_found'); return; }
    const etag = `"${artifact.sha256}"`;
    let range;
    if (req.headers.range !== undefined && (req.headers['if-range'] === undefined || req.headers['if-range'] === etag)) {
      range = parseRange(req.headers.range, artifact.sizeBytes);
      if (!range) {
        fail(416, 'gl_video_range_invalid', { 'Content-Range': `bytes */${artifact.sizeBytes}`, 'Accept-Ranges': 'bytes' });
        return;
      }
    }
    let stream;
    try {
      res.setTimeout(30000, () => { stream?.destroy(); res.destroy(); });
      stream = await openDownload(job.artifactRequest, range, res);
      res.writeHead(range ? 206 : 200, { ...headers(), 'Content-Type': artifact.mime,
        'Content-Length': range ? range.end - range.start + 1 : artifact.sizeBytes,
        'Content-Disposition': `attachment; filename="render.${artifact.extension}"`, 'Accept-Ranges': 'bytes', ETag: etag,
        ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${artifact.sizeBytes}` } : {}) });
      await pipeline(stream, res);
    } catch (error) {
      if (res.headersSent) res.destroy();
      else if (storageFault || closing) fail(503, 'gl_video_storage_unavailable');
      else if (error.code === 'READER_LIMIT_EXCEEDED' || error.code === 'STORE_BUSY') fail(429, 'gl_video_download_limit');
      else fail(404, 'gl_video_artifact_not_found');
    } finally {
      res.setTimeout(0);
      if (stream) await stopDownload(stream);
    }
  }

  async function handle(req, res, url) {
    const raw = String(req.url || '').split('?')[0];
    if (url.pathname !== PREFIX && !url.pathname.startsWith(PREFIX + '/') && raw !== PREFIX && !raw.startsWith(PREFIX + '/')) return false;
    let origin = '';
    const headers = () => ({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin',
        'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range, Content-Disposition, ETag' } : {}) });
    const send = (status, body, extra) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { ...headers(), 'Content-Type': 'application/json', ...extra });
      res.end(status === 204 ? undefined : JSON.stringify(body));
    };
    const fail = (status, code, extra, details) => send(status, { success: false, code, ...details }, extra);
    res.setHeader('Connection', 'close');
    if (req.url.includes('?') || raw !== url.pathname || raw.includes('%') || raw.includes('\\')) {
      fail(400, 'gl_video_request_invalid');
      return true;
    }
    if (req.method === 'OPTIONS') {
      origin = security.normalizeOrigin(req.headers.origin || '');
      if (!origin || origin !== req.headers.origin || !security.getPairing(origin)) {
        origin = '';
        fail(403, 'origin_not_paired');
      } else {
        send(204, {}, { 'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, X-Alorbach-Bridge-Token, Range, If-Range',
          'Access-Control-Allow-Private-Network': 'true' });
      }
      return true;
    }
    const token = req.headers['x-alorbach-bridge-token'];
    if (typeof token !== 'string' || !token || token.length > 4096 || token.trim() !== token) {
      fail(403, 'origin_not_paired');
      return true;
    }
    origin = requirePairing(req, res, security);
    if (!origin) return true;
    if (origin !== req.headers.origin) { fail(403, 'origin_not_paired'); return true; }
    if (!enabled || closing) { fail(503, 'gl_video_unavailable'); return true; }
    const ownerHash = sha256(token);
    const owner = { origin, ownerHash, ownerKey: pairingKey(origin, token) };
    prune();
    if (raw !== PREFIX) {
      const match = ITEM.exec(raw);
      const job = match && jobs.get(match[1]);
      if (match?.[2] === 'artifacts' && req.method === 'DELETE') {
        if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) {
          fail(400, 'gl_video_request_invalid');
        } else if (job && (job.ownerKey !== owner.ownerKey || !job.managerId)) {
          fail(404, 'gl_video_job_not_found');
        } else if (job && job.status !== 'completed') {
          fail(409, 'gl_video_artifact_not_ready');
        } else if (storageFault || !configured) {
          fail(503, 'gl_video_storage_unavailable');
        } else {
          try {
            await storageBudget?.ready();
            const store = await initializeStorage();
            // Recovered artifacts outlive process-local manifests.
            const released = job?.artifactsDeleted ? 0 : await store.removePublishedJob(sha256(owner.ownerKey), match[1]);
            if (job) {
              delete job.artifact;
              job.artifactsDeleted = true;
            }
            send(200, { success: true, released_bytes: released, artifact_quota: quota(store, owner.ownerKey) });
          } catch (error) {
            if (error.code === 'NOT_FOUND') fail(404, 'gl_video_job_not_found');
            else if (error.code === 'WORKSPACE_BUSY') fail(409, 'gl_video_artifact_busy');
            else fail(503, 'gl_video_storage_unavailable');
          }
        }
      } else if (!job || job.ownerKey !== owner.ownerKey || !job.managerId) {
        fail(404, 'gl_video_job_not_found');
      } else if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) {
        fail(400, 'gl_video_request_invalid');
      } else if (!match[2] && req.method === 'GET') {
        send(200, { success: true, job: manifest(job), retention_ms: RETENTION_MS });
      } else if ((match[2] === 'cancel' && req.method === 'POST') || (!match[2] && req.method === 'DELETE')) {
        const cancelled = jobManager.cancel(job.managerId, owner);
        if (cancelled && !jobManager.running.has(job.managerId)) await job.settled;
        send(200, { success: true, cancel_requested: cancelled, job: manifest(job) });
      } else if (match[2] === 'artifacts/result' && req.method === 'GET') {
        await download(req, res, job, headers, fail);
      } else {
        fail(405, 'method_not_allowed');
      }
      return true;
    }
    if (req.method !== 'POST') { fail(405, 'method_not_allowed'); return true; }
    const length = Number(req.headers['content-length']);
    if (req.headers['content-type'] !== 'application/json' || req.headers['transfer-encoding'] ||
      !Number.isSafeInteger(length) || length < 2 || length > MAX_BODY) {
      fail(length > MAX_BODY ? 413 : 400, 'gl_video_request_invalid');
      return true;
    }
    if (readers >= 2) { fail(429, 'gl_video_admission_full'); return true; }
    readers++;
    const timer = setTimeout(() => req.destroy(), 5000);
    timer.unref();
    try {
      const parts = [];
      let received = 0;
      for await (const part of req) {
        received += part.length;
        if (received > length) throw new Error('Invalid request length');
        parts.push(part);
      }
      clearTimeout(timer);
      if (received !== length) throw new Error('Invalid request length');
      if (closing) fail(503, 'gl_video_unavailable');
      else await admit(JSON.parse(Buffer.concat(parts).toString('utf8')), owner, token, send, fail);
    } catch {
      fail(400, 'gl_video_request_invalid');
    } finally {
      clearTimeout(timer);
      readers--;
    }
    return true;
  }

  function close() {
    if (!closePromise) {
      closing = true;
      clearInterval(cleanupTimer);
      const pending = [...jobs.values()];
      for (const job of pending) if (job.managerId) jobManager.cancel(job.managerId, job);
      closePromise = (async () => {
        await Promise.allSettled([...downloadOpenings]);
        await Promise.all([...downloads].map(stopDownload));
        await Promise.all(pending.map(job => job.prepared));
        await Promise.all(pending.map(job => job.settled));
        if (pending.some(job => job.status === 'quarantined')) throw new Error('GL video worker termination is unconfirmed');
        if (storageFault) throw new Error('GL video storage cleanup is unconfirmed');
        if (storePromise) await (await storePromise).close();
      })();
    }
    return closePromise;
  }

  return { handle, availability, capabilities, initializeStorage, close };
}

module.exports = { createGlVideoRoutes };

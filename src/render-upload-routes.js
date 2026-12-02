'use strict';

// Additive staging API only. Never executes uploads or exposes filesystem paths.
// Configuration is supplied by the operator to createServer, never by HTTP.
const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { RenderUploadStore, MAX_CHUNK_BYTES } = require('./render-upload-store');
const { receiveMultipartUpload, parseMultipartRequest } = require('./multipart-render-upload');
const { createMultipartUploadLifecycle } = require('./multipart-upload-lifecycle');

const PREFIX = '/v1/relay/render/uploads';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const ITEM = new RegExp(`^${PREFIX}/(${UUID})(?:/(complete)|/chunks/(0|[1-9][0-9]{0,7}))?$`);
const SHA256 = /^[0-9a-f]{64}$/;
const ERRORS = {
  INVALID_ARGUMENT: [400, 'invalid_upload_request'], CHUNK_ORDER: [409, 'chunk_order'],
  CHUNK_CONFLICT: [409, 'chunk_conflict'], CHUNK_SIZE: [400, 'chunk_size'],
  CHUNK_HASH: [400, 'chunk_hash'], UPLOAD_HASH: [400, 'upload_hash'],
  NOT_FOUND: [404, 'upload_not_found'], UPLOAD_EXPIRED: [410, 'upload_expired'],
  UPLOAD_INCOMPLETE: [409, 'upload_incomplete'], UPLOAD_BUSY: [409, 'upload_busy'],
  UPLOAD_PINNED: [409, 'upload_busy'],
  LIMIT_EXCEEDED: [429, 'upload_quota'], STORE_BUSY: [429, 'upload_busy'],
};
function invalid() { throw Object.assign(new Error('Invalid upload request'), { code: 'INVALID_ARGUMENT' }); }

function renderUploadConfigFromEnv(env = process.env) {
  const prefix = 'ALORBACH_RELAY_RENDER_UPLOADS_';
  const enabled = env[`${prefix}ENABLED`];
  if (enabled === undefined || enabled === '' || enabled === '0') return { enabled: false };
  if (enabled !== '1') throw new Error(`${prefix}ENABLED must be 0 or 1`);
  if (env[`${prefix}PRIVATE_ROOT_CONFIRMED`] !== '1') throw new Error('Render upload environment configuration requires explicit private-root ACL confirmation');
  const root = env[`${prefix}ROOT`];
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.parse(path.resolve(root)).root === path.resolve(root)) throw new Error('Render upload environment configuration requires an absolute dedicated private root');
  const result = { enabled: true, root, privateRootConfirmed: true };
  const limits = {
    MAX_FILE_BYTES: ['maxFileBytes', 1024 ** 4], MAX_TOTAL_BYTES: ['maxTotalBytes', 4 * 1024 ** 4],
    MAX_PRINCIPAL_BYTES: ['maxPrincipalBytes', 1024 ** 4], MAX_UPLOADS: ['maxUploads', 1024],
    MAX_PRINCIPAL_UPLOADS: ['maxPrincipalUploads', 1024], MAX_CHUNKS: ['maxChunks', 65536],
    TTL_MS: ['ttlMs', 30 * 24 * 60 * 60 * 1000], UPLOAD_TIMEOUT_MS: ['uploadTimeoutMs', 600000],
    MAX_CONCURRENT_REQUESTS: ['maxConcurrentRequests', 8],
  };
  for (const [suffix, [key, maximum]] of Object.entries(limits)) {
    const value = env[`${prefix}${suffix}`];
    if (value === undefined) continue;
    if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > maximum) throw new Error(`Invalid render upload environment limit: ${suffix}`);
    result[key] = Number(value);
  }
  return result;
}
function length(req, maximum, allowMissing = false) {
  if (allowMissing && req.headers['content-length'] === undefined && !req.headers['transfer-encoding']) return 0;
  if (req.headers['transfer-encoding'] || !/^(0|[1-9][0-9]*)$/.test(req.headers['content-length'] || '')) invalid();
  const size = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(size) || size > maximum) invalid();
  return size;
}
function send(req, res, status, body, origin, headers = {}) {
  if (res.destroyed || res.writableEnded) return;
  const cors = origin ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin' } : {};
  // Unconsumed bodies must never be drained without a bound or reused as another
  // HTTP request. Send the small error, then close this connection.
  const close = !req.complete;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors, ...(close ? { Connection: 'close' } : {}), ...headers });
  // Connection: close lets Node flush the response before closing the socket.
  // Destroying IncomingMessage on 'finish' can instead reset that response.
  res.end(status === 204 ? undefined : JSON.stringify(body));
}

function createRenderUploadRoutes({ config = {}, security, requirePairing, storageBudget, getStorageSettings }) {
  const enabled = config.enabled === true;
  const timeoutMs = config.uploadTimeoutMs ?? 120000;
  const maxRequests = config.maxConcurrentRequests ?? 2;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000 || !Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > 8) throw new Error('Invalid render upload admission settings');
  const multipartLifecycle = createMultipartUploadLifecycle({ timeoutMs });
  if (enabled && (config.privateRootConfirmed !== true || typeof config.root !== 'string' || !path.isAbsolute(config.root) || path.parse(path.resolve(config.root)).root === path.resolve(config.root))) {
    throw new Error('Render uploads require an absolute operator-selected private root and privateRootConfirmed: true');
  }
  let storePromise;
  let closing = false;
  let admissions = 0;
  let cleanupTimer;
  let cleanupPending = false;
  const pendingPins = new Set();
  const activePins = new Set();
  const pendingImports = new Set();
  const activeImports = new Set();
  let importRollbackFailed = false;
  function getStore() {
    if (closing) throw new Error('Upload storage unavailable');
    if (!storePromise) {
      storePromise = (async () => {
        // Windows ACLs cannot be validated portably here. privateRootConfirmed
        // explicitly attests exclusive operator access, including all ancestors.
        if (process.platform !== 'win32') {
          try {
            const stat = await fs.lstat(config.root);
            if (stat.mode & 0o077) throw new Error('Upload root permissions are not private');
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        const store = await RenderUploadStore.open({
          root: config.root, maxFileBytes: config.maxFileBytes, maxTotalBytes: config.maxTotalBytes,
          maxPrincipalBytes: config.maxPrincipalBytes, maxUploads: config.maxUploads,
          maxPrincipalUploads: config.maxPrincipalUploads, maxChunks: config.maxChunks, ttlMs: config.ttlMs,
          storageBudget, getTtlMs: getStorageSettings ? () => config.ttlMs ?? getStorageSettings().retention_ms : undefined,
        });
        cleanupTimer = setInterval(() => {
          if (cleanupPending || closing) return;
          cleanupPending = true;
          store.cleanup().catch(() => {}).finally(() => { cleanupPending = false; });
        }, Math.min(config.ttlMs ?? 60000, 60000));
        cleanupTimer.unref();
        return store;
      })();
    }
    return storePromise;
  }

  // Server-only streaming ingestion, shared by multipart and HTTPS imports.
  // The existing store reserves the entire payload before any source bytes are
  // read. A single bounded chunk is buffered to obtain its required SHA-256;
  // awaiting each putChunk preserves backpressure and the existing disk budget.
  const fileImports = Object.freeze({ import({ origin, token, totalBytes, sha256, stream, signal } = {}) {
    const operation = (async () => {
      const unavailable = () => Object.assign(new Error('Upload storage unavailable'), { code: 'STORE_CLOSED' });
      const validateOwner = () => {
        if (typeof token !== 'string' || !token || token.length > 4096 || token.trim() !== token ||
            typeof origin !== 'string' || !origin || security.normalizeOrigin(origin) !== origin ||
            !security.validateBridgeToken(origin, token)) {
          throw Object.assign(new Error('Upload not found'), { code: 'NOT_FOUND' });
        }
      };
      if (!enabled || closing || importRollbackFailed) throw unavailable();
      validateOwner();
      if (!Number.isSafeInteger(totalBytes) || totalBytes < 1 || typeof sha256 !== 'string' || !SHA256.test(sha256) ||
          !(stream instanceof Readable) || (signal !== undefined && !(signal instanceof AbortSignal))) invalid();
      if (admissions >= maxRequests) throw Object.assign(new Error('Upload admission limit exceeded'), { code: 'STORE_BUSY' });
      admissions++;
      const controller = new AbortController();
      activeImports.add(controller);
      let store;
      let created;
      let timer;
      let rejectStopped;
      const stopped = new Promise((_, reject) => { rejectStopped = reject; });
      stopped.catch(() => {});
      const owner = { origin, principal: `pairing:${crypto.createHash('sha256').update(token).digest('hex')}` };
      const abortError = () => controller.signal.reason || Object.assign(new Error('Upload aborted'), { code: 'UPLOAD_ABORTED' });
      const destroySource = () => { rejectStopped(abortError()); stream.destroy(abortError()); };
      const cancel = () => controller.abort(Object.assign(new Error('Upload aborted'), { code: 'UPLOAD_ABORTED' }));
      // A source can fail while initialization or a disk write is pending. Keep
      // the error observed until its async iterator is established or destroyed.
      const observeError = () => {};
      stream.on('error', observeError);
      controller.signal.addEventListener('abort', destroySource, { once: true });
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      const check = () => {
        if (controller.signal.aborted) throw abortError();
        if (closing || importRollbackFailed) throw unavailable();
        validateOwner();
      };
      try {
        check();
        timer = setTimeout(() => controller.abort(Object.assign(new Error('Upload timed out'), { code: 'UPLOAD_TIMEOUT' })), timeoutMs);
        timer.unref();
        store = await getStore();
        check();
        await store.cleanup();
        check();
        const chunkBytes = Math.min(1024 * 1024, totalBytes);
        created = await store.createImport({ ...owner, totalBytes, chunkBytes, sha256 });
        check();
        const request = { ...owner, id: created.id };
        let buffer = Buffer.allocUnsafe(chunkBytes);
        let used = 0;
        let received = 0;
        let index = 0;
        const commitChunk = async () => {
          check();
          const bytes = buffer.subarray(0, used);
          await store.putChunk({ ...request, index, size: used, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), stream: Readable.from([bytes]) });
          check();
          index++;
          used = 0;
        };
        const iterator = stream[Symbol.asyncIterator]();
        while (true) {
          // A custom Readable may delay its destroy callback indefinitely. Do
          // not let that block transaction rollback or retain a root lock on
          // shutdown. The outstanding next() is observed by Promise.race and
          // cannot perform store writes after this transaction has stopped.
          const item = await Promise.race([iterator.next(), stopped]);
          if (item.done) break;
          const bytes = item.value;
          check();
          if (!(bytes instanceof Uint8Array)) invalid();
          received += bytes.byteLength;
          if (!Number.isSafeInteger(received) || received > totalBytes) throw Object.assign(new Error('Upload length mismatch'), { code: 'CHUNK_SIZE' });
          let offset = 0;
          while (offset < bytes.byteLength) {
            const count = Math.min(buffer.length - used, bytes.byteLength - offset);
            buffer.set(bytes.subarray(offset, offset + count), used);
            used += count;
            offset += count;
            if (used === buffer.length) await commitChunk();
          }
        }
        check();
        if (received !== totalBytes || !stream.readableEnded) throw Object.assign(new Error('Upload length mismatch'), { code: 'CHUNK_SIZE' });
        if (used) await commitChunk();
        check();
        await store.finalize(request);
        // Revocation, disconnect and shutdown can occur during final hash/disk
        // verification. An unreturned upload is still private and removable.
        check();
        const snapshot = await store.finishImport(request, { validate: check });
        return snapshot;
      } catch (error) {
        stream.destroy();
        if (created) {
          try {
            await store.finishImport({ ...owner, id: created.id }, { rollback: true });
          } catch {
            // Retain the store's reservation and fail further imports closed.
            // Never claim rollback success or release bytes still on disk.
            importRollbackFailed = true;
            throw Object.assign(new Error('Upload rollback failed'), { code: 'IMPORT_ROLLBACK_FAILED' });
          }
        }
        throw error;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        controller.signal.removeEventListener('abort', destroySource);
        // Leave error observation through close: destroy(error) schedules its
        // error event asynchronously, including for an already-aborted signal.
        if (!stream.closed) stream.once('close', () => stream.off('error', observeError));
        else stream.off('error', observeError);
        activeImports.delete(controller);
        admissions--;
      }
    })();
    pendingImports.add(operation);
    operation.then(() => pendingImports.delete(operation), () => pendingImports.delete(operation));
    return operation;
  } });

  // This capability is passed only to in-process render coordinators. It never
  // exposes the store, filesystem paths, job secrets, or an HTTP download route.
  const blenderUploads = Object.freeze({ pin({ id, origin, token } = {}) {
    const operation = (async () => {
      if (!enabled || closing) throw Object.assign(new Error('Upload storage unavailable'), { code: 'STORE_CLOSED' });
      if (typeof token !== 'string' || !token || token.length > 4096 || token.trim() !== token ||
          typeof origin !== 'string' || !origin || security.normalizeOrigin(origin) !== origin ||
          !security.validateBridgeToken(origin, token)) {
        throw Object.assign(new Error('Upload not found'), { code: 'NOT_FOUND' });
      }
      const owner = { id, origin, principal: `pairing:${crypto.createHash('sha256').update(token).digest('hex')}` };
      const store = await getStore();
      if (closing) throw Object.assign(new Error('Upload storage unavailable'), { code: 'STORE_CLOSED' });
      const snapshot = await store.status(owner);
      const capability = await store.createJobCapability();
      // pin() atomically checks the owner, completion and TTL under the store's
      // mutation queue. cleanup()/DELETE cannot remove a queued or running job's
      // source, even if its original upload TTL expires while the job waits.
      await store.pin(owner, capability);
      const streams = new Set();
      let released = false;
      let releasePromise;
      let opening = Promise.resolve();
      const lease = Object.freeze({
        sizeBytes: snapshot.totalBytes,
        sha256: snapshot.sha256,
        open() {
          if (released) return Promise.reject(Object.assign(new Error('Upload lease released'), { code: 'INVALID_CAPABILITY' }));
          const result = opening.then(async () => {
            if (released) throw Object.assign(new Error('Upload lease released'), { code: 'INVALID_CAPABILITY' });
            if (streams.size) throw Object.assign(new Error('Upload lease already has a reader'), { code: 'UPLOAD_BUSY' });
            const stream = await store.openLeaseReadStream(owner, capability);
            streams.add(stream);
            stream.once('close', () => streams.delete(stream));
            return stream;
          });
          opening = result.then(() => {}, () => {});
          return result;
        },
        release() {
          if (!releasePromise) {
            released = true;
            releasePromise = (async () => {
              await opening;
              await Promise.all([...streams].map(stream => new Promise(resolve => {
                if (stream.closed) return resolve();
                stream.once('close', resolve);
                stream.destroy();
              })));
              await store.releaseLease(owner, capability);
              activePins.delete(lease);
            })();
          }
          return releasePromise;
        },
      });
      activePins.add(lease);
      return lease;
    })();
    pendingPins.add(operation);
    operation.then(() => pendingPins.delete(operation), () => pendingPins.delete(operation));
    return operation;
  } });

  async function handle(req, res, url) {
    const rawPath = String(req.url || '').split('?')[0];
    if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`) && rawPath !== PREFIX && !rawPath.startsWith(`${PREFIX}/`)) return false;
    let origin = '';
    let timer;
    let timedOut = false;
    let aborted = false;
    let admitted = false;
    const onAborted = () => { aborted = true; };
    const reply = (status, code, extra = {}) => send(req, res, status, { success: false, code, message: 'Render upload request could not be completed.', ...extra }, origin);
    try {
      if (!enabled || closing) { reply(404, 'upload_not_available'); return true; }
      // All query parameters are rejected before requirePairing, which supports
      // legacy query tokens on unrelated routes. Encoded/normalized paths are
      // rejected as well, preventing path traversal and ambiguous identifiers.
      if (url.search || rawPath !== url.pathname || rawPath.includes('%') || rawPath.includes('\\')) invalid();
      const match = ITEM.exec(rawPath);
      const multipart = rawPath === `${PREFIX}/multipart`;
      if (rawPath !== PREFIX && !match && !multipart) invalid();
      if (req.method === 'OPTIONS') {
        const candidate = security.normalizeOrigin(req.headers.origin || '');
        if (!candidate || candidate !== req.headers.origin || !security.getPairing(candidate)) { reply(403, 'origin_not_paired'); return true; }
        origin = candidate;
        send(req, res, 204, {}, origin, { 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Alorbach-Bridge-Token, X-Upload-SHA256', 'Access-Control-Allow-Private-Network': 'true', 'Access-Control-Max-Age': '300' });
        return true;
      }
      // Header-only authentication. Principal is the validated pairing credential
      // fingerprint, so re-pairing the same origin cannot inherit old uploads.
      const token = req.headers['x-alorbach-bridge-token'];
      if (typeof token !== 'string' || !token || token.length > 4096 || token.trim() !== token) { reply(403, 'origin_not_paired'); return true; }
      // The shared helper writes its own authentication error. Set this before
      // calling it so an unauthenticated slow body cannot keep the socket open.
      res.setHeader('Connection', 'close');
      origin = requirePairing(req, res, security);
      if (!origin) return true;
      res.removeHeader('Connection');
      if (origin !== req.headers.origin) invalid();
      const principal = `pairing:${crypto.createHash('sha256').update(token).digest('hex')}`;
      const owner = { origin, principal, ...(match ? { id: match[1] } : {}) };
      const action = multipart && req.method === 'POST' ? 'multipart' : rawPath === PREFIX && req.method === 'POST' ? 'create' : match && !match[2] && match[3] === undefined && req.method === 'GET' ? 'status' : match && match[3] !== undefined && req.method === 'PUT' ? 'chunk' : match && match[2] && req.method === 'POST' ? 'complete' : match && !match[2] && match[3] === undefined && req.method === 'DELETE' ? 'remove' : '';
      if (!action) { reply(405, 'method_not_allowed'); return true; }
      if (action === 'multipart' && importRollbackFailed) { reply(503, 'upload_storage_unavailable'); return true; }
      if (admissions >= maxRequests) { reply(429, 'upload_busy'); return true; }
      admissions++;
      admitted = true;
      if (action === 'multipart') {
        parseMultipartRequest(req);
        await multipartLifecycle.run(req, res, async signal => {
          const store = await getStore();
          const upload = await receiveMultipartUpload({ req, store, owner, signal });
          send(req, res, 201, { success: true, upload }, origin);
        });
        return true;
      }
      req.once('aborted', onAborted);
      timer = setTimeout(() => { timedOut = true; req.destroy(); }, timeoutMs);
      timer.unref();
      let size;
      if (action === 'create') {
        size = length(req, 4096);
        if (req.headers['content-type'] !== 'application/json') invalid();
      } else if (action === 'chunk') {
        size = length(req, MAX_CHUNK_BYTES);
        if (!size || req.headers['content-type'] !== 'application/octet-stream' || !SHA256.test(req.headers['x-upload-sha256'] || '')) invalid();
      } else if (length(req, 0, true) !== 0) invalid();
      const store = await getStore();
      if (timedOut || aborted || req.destroyed) throw new Error('Upload request disconnected');
      let result;
      if (action === 'create') {
        const parts = [];
        let received = 0;
        for await (const bytes of req) {
          received += bytes.length;
          if (received > size) invalid();
          parts.push(bytes);
        }
        if (received !== size) invalid();
        let body;
        try { body = JSON.parse(Buffer.concat(parts, received).toString('utf8')); } catch { invalid(); }
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['total_bytes', 'chunk_bytes', 'sha256'].includes(key))) invalid();
        clearTimeout(timer);
        await store.cleanup();
        result = await store.create({ ...owner, totalBytes: body.total_bytes, chunkBytes: body.chunk_bytes, sha256: body.sha256 });
      } else if (action === 'chunk') {
        // IncomingMessage is consumed by the store's async iterator; every disk
        // write is awaited, preserving backpressure without buffering a chunk.
        result = await store.putChunk({ ...owner, index: Number(match[3]), size, sha256: req.headers['x-upload-sha256'], stream: req });
      } else {
        clearTimeout(timer);
        if (action === 'status') result = await store.status(owner);
        else if (action === 'complete') result = await store.finalize(owner);
        else { await store.remove(owner); result = { removed: true }; }
      }
      send(req, res, action === 'create' ? 201 : 200, { success: true, upload: result }, origin);
    } catch (error) {
      if (error.code === 'IMPORT_ROLLBACK_FAILED') importRollbackFailed = true;
      if (!aborted && !res.destroyed && !res.writableEnded) {
        const [status, code] = timedOut ? [408, 'upload_timeout'] : (ERRORS[error.code] || [503, 'upload_storage_unavailable']);
        reply(status, code);
      }
    } finally {
      clearTimeout(timer);
      req.off('aborted', onAborted);
      if (admitted) admissions--;
    }
    return true;
  }

  let closePromise;
  function close() {
    if (!closePromise) {
      closing = true;
      for (const controller of activeImports) controller.abort(Object.assign(new Error('Upload storage closed'), { code: 'STORE_CLOSED' }));
      closePromise = (async () => {
        const multipartOutcomes = await multipartLifecycle.close();
        if (multipartOutcomes.some(outcome => outcome.status === 'rejected' && outcome.reason?.code === 'IMPORT_ROLLBACK_FAILED')) importRollbackFailed = true;
        await Promise.allSettled([...pendingImports]);
        await Promise.allSettled([...pendingPins]);
        await Promise.all([...activePins].map(lease => lease.release()));
        if (importRollbackFailed) {
          clearInterval(cleanupTimer);
          // A failed rollback retains its import hold and reservation. Keep the
          // owner lock and reject readiness until operator recovery succeeds.
          throw Object.assign(new Error('Upload rollback failed'), { code: 'IMPORT_ROLLBACK_FAILED' });
        }
        if (storePromise) {
          let store;
          try { store = await storePromise; } catch { return; }
          clearInterval(cleanupTimer);
          await store.close();
        }
      })();
    }
    return closePromise;
  }
  return { handle, close, blenderUploads: enabled ? blenderUploads : null, fileImports, initializeStorage: () => enabled ? getStore() : Promise.resolve() };
}

module.exports = { createRenderUploadRoutes, renderUploadConfigFromEnv };

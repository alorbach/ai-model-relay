'use strict';

const { downloadHttpsUrl } = require('./safe-https-download');
const PREFIX = '/v1/relay/render/import-url';
const ERRORS = {
  URL_INVALID: [400, 'invalid_import_url'], URL_BLOCKED: [400, 'import_url_blocked'],
  URL_SIZE: [413, 'import_size'], URL_REDIRECT_LIMIT: [400, 'import_redirect_limit'],
  URL_RESPONSE: [400, 'import_response'], URL_TIMEOUT: [408, 'import_timeout'],
  URL_CANCELLED: [408, 'import_cancelled'], URL_UNAVAILABLE: [502, 'import_unavailable'],
  LIMIT_EXCEEDED: [429, 'upload_quota'], STORE_BUSY: [429, 'upload_busy'],
  INVALID_ARGUMENT: [400, 'invalid_import_request'], UPLOAD_HASH: [400, 'upload_hash'],
};
function invalid() { throw Object.assign(new Error('Invalid import request'), { code: 'INVALID_ARGUMENT' }); }
function integer(value, fallback, max) {
  value = value ?? fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error('Invalid URL import limit');
  return value;
}
function send(req, res, status, body, origin, headers = {}) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    ...(origin ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin' } : {}),
    ...(!req.complete ? { Connection: 'close' } : {}), ...headers,
  });
  res.end(status === 204 ? undefined : JSON.stringify(body));
}

// uploads.import({origin, token, stream, totalBytes, sha256, signal}) is a
// server-only capability supplied by render-upload-routes. It MUST authenticate
// the owner, reserve the existing per-owner/shared budget before reading, compute
// validate the file hash, commit only on exact length + completed stream, check cancellation
// before commit, and roll back all staged chunks on failure before rejecting.
// The required SHA-256 supplies integrity validation; the URL never supplies auth to
// the remote host. The returned snapshot has the existing owner-bound upload ID.
function createRenderUrlImportRoutes({ config = {}, security, requirePairing, uploads, download = downloadHttpsUrl }) {
  const enabled = config.enabled === true;
  const maxBytes = integer(config.maxFileBytes, 32 * 1024 ** 3, 1024 ** 4);
  const timeoutMs = integer(config.uploadTimeoutMs, 120000, 600000);
  const maxRequests = integer(config.maxConcurrentRequests, 2, 8);
  if (enabled && (!uploads || typeof uploads.import !== 'function')) throw new Error('URL imports require authenticated file-import storage');
  const pending = new Set();
  const controllers = new Set();
  let closing = false;
  let admissions = 0;
  async function process(req, res, url) {
    let origin = '';
    let admitted = false;
    let timer;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const onClose = () => { if (!res.writableEnded) cancel(); };
    const reply = (status, code) => send(req, res, status, { success: false, code, message: 'HTTPS file import could not be completed.' }, origin);
    try {
      if (!enabled || closing) { reply(404, 'import_not_available'); return true; }
      const rawPath = String(req.url || '').split('?')[0];
      if (url.search || rawPath !== PREFIX || url.pathname !== PREFIX) invalid();
      if (req.method === 'OPTIONS') {
        const candidate = security.normalizeOrigin(req.headers.origin || '');
        if (!candidate || candidate !== req.headers.origin || !security.getPairing(candidate)) { reply(403, 'origin_not_paired'); return true; }
        origin = candidate;
        send(req, res, 204, {}, origin, { 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Alorbach-Bridge-Token', 'Access-Control-Allow-Private-Network': 'true', 'Access-Control-Max-Age': '300' });
        return true;
      }
      const token = req.headers['x-alorbach-bridge-token'];
      if (typeof token !== 'string' || !token || token.length > 4096 || token.trim() !== token) { reply(403, 'origin_not_paired'); return true; }
      res.setHeader('Connection', 'close');
      origin = requirePairing(req, res, security);
      if (!origin) return true;
      res.removeHeader('Connection');
      if (origin !== req.headers.origin) invalid();
      if (req.method !== 'POST') { reply(405, 'method_not_allowed'); return true; }
      if (admissions >= maxRequests) { reply(429, 'upload_busy'); return true; }
      admissions++;
      admitted = true;
      controllers.add(controller);
      req.once('aborted', cancel);
      res.once('close', onClose);
      timer = setTimeout(() => { controller.abort(); if (!req.complete) req.destroy(); }, timeoutMs);
      timer.unref();
      if (req.headers['content-type'] !== 'application/json' || req.headers['transfer-encoding'] || !/^[1-9][0-9]*$/.test(req.headers['content-length'] || '')) invalid();
      const length = Number(req.headers['content-length']);
      if (!Number.isSafeInteger(length) || length > 12288) invalid();
      const parts = [];
      let received = 0;
      for await (const bytes of req) {
        received += bytes.length;
        if (received > length) invalid();
        parts.push(bytes);
      }
      if (received !== length) invalid();
      let body;
      try { body = JSON.parse(Buffer.concat(parts, received).toString('utf8')); } catch { invalid(); }
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['url', 'sha256'].includes(key)) || typeof body.url !== 'string' ||
          typeof body.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(body.sha256)) invalid();
      if (controller.signal.aborted) throw Object.assign(new Error('Import cancelled'), { code: 'URL_CANCELLED' });
      const upload = await download(body.url, { maxBytes, timeoutMs, signal: controller.signal, consume: ({ stream, totalBytes, signal }) => uploads.import({ origin, token, stream, totalBytes, sha256: body.sha256, signal }) });
      send(req, res, 201, { success: true, upload }, origin);
    } catch (error) {
      const [status, code] = controller.signal.aborted ? [408, 'import_timeout'] : (ERRORS[error.code] || [503, 'upload_storage_unavailable']);
      reply(status, code);
    } finally {
      clearTimeout(timer);
      req.off('aborted', cancel);
      res.off('close', onClose);
      controllers.delete(controller);
      if (admitted) admissions--;
    }
    return true;
  }
  function handle(req, res, url) {
    const rawPath = String(req.url || '').split('?')[0];
    if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`) && rawPath !== PREFIX && !rawPath.startsWith(`${PREFIX}/`)) return Promise.resolve(false);
    const operation = process(req, res, url);
    pending.add(operation);
    operation.then(() => pending.delete(operation), () => pending.delete(operation));
    return operation;
  }
  let closePromise;
  function close() {
    if (!closePromise) {
      closing = true;
      for (const controller of controllers) controller.abort();
      closePromise = Promise.allSettled([...pending]).then(() => {});
    }
    return closePromise;
  }
  return { handle, close };
}

module.exports = { createRenderUrlImportRoutes };

'use strict';

// Authenticated reservation/status scaffold. Rendering remains fail-closed:
// GPU, Unix-socket egress and independent media acceptance are still missing.
const crypto = require('crypto');
const { createRemotionSandbox, validateRemotionSettings } = require('./render-remotion-sandbox');
const { createRegistryInstallerSandbox } = require('./remotion-registry-sandbox');
const { prepareRemotionProject, runRemotionDevelopmentPipeline } = require('./remotion-development-pipeline');
const PREFIX = '/v1/relay/jobs/render/remotion';

function remotionConfigFromEnv(env = process.env) {
  return {
    // This flag configures development only; it cannot enable public execution.
    developmentEnabled: env.AI_MODEL_RELAY_REMOTION_DEVELOPMENT_ENABLED === '1',
    dockerExecutable: env.AI_MODEL_RELAY_REMOTION_DOCKER || '',
    imageId: env.AI_MODEL_RELAY_REMOTION_IMAGE || '',
    installerImageId: env.AI_MODEL_RELAY_REMOTION_INSTALLER_IMAGE || '',
    gatewayImageId: env.AI_MODEL_RELAY_REMOTION_GATEWAY_IMAGE || '',
  };
}

function createRemotionRoutes({ config = {}, jobManager, security, requirePairing, sandbox, installer } = {}) {
  const renderer = sandbox || createRemotionSandbox({ ...config, enabled: config.developmentEnabled === true });
  const registry = installer || createRegistryInstallerSandbox({ ...config, transport: 'unix' });
  let closing = false, unsafe = false;
  const pending = new Map();
  function owner(origin, token) {
    if (typeof origin !== 'string' || !origin || security?.normalizeOrigin(origin) !== origin ||
        typeof token !== 'string' || !token || token.length > 4096 || token.trim() !== token ||
        !security.validateBridgeToken(origin, token)) return null;
    return { origin, ownerHash: crypto.createHash('sha256').update(token).digest('hex') };
  }
  function availability() {
    return { operational: false, development_only: true, closing, quarantined: unsafe,
      registry: registry.availability(), renderer: renderer.availability(),
      content_verification_available: false, lifecycle_scripts: false,
      blockers: ['unix_registry_egress_acceptance', 'hardware_webgl_acceptance', 'independent_media_verification'] };
  }
  function enqueueDevelopment(request, run, model) {
    const identity = owner(request?.origin, request?.token);
    if (!identity || closing || unsafe || config.developmentEnabled !== true || typeof jobManager?.enqueue !== 'function') throw new Error('remotion_development_unavailable');
    const id = crypto.randomUUID();
    const admitted = jobManager.enqueue({ requestId: id, type: 'render', model,
      provider: 'local-remotion', resource: 'gpu', ...identity }, run);
    const job = { id: admitted.id, identity, promise: admitted.promise };
    pending.set(admitted.id, job);
    // No diagnostics, props, manifests, tokens or source are added to manager
    // logs; callers receive only this local development admission handle.
    admitted.promise.then(result => { if (result?.termination_confirmed !== true || result?.quarantined) unsafe = true; }, () => { unsafe = true; })
      .finally(() => pending.delete(admitted.id)).catch(() => {});
    return admitted;
  }
  function enqueueGpuProbe(request) {
    return enqueueDevelopment(request, session => renderer.probeGpu(session), 'remotion-hardware-probe');
  }
  function enqueueDevelopmentRender(request, input, output) {
    const payload = validateRemotionSettings(request?.payload);
    if (!payload) { input?.destroy?.(); throw new Error('remotion_payload_invalid'); }
    try {
      prepareRemotionProject(request.project);
      const admitted = enqueueDevelopment(request, session => runRemotionDevelopmentPipeline({
        installer: registry, renderer, payload, project: request.project, session, input, output,
      }), 'remotion-development-sandbox');
      admitted.promise.finally(() => input?.destroy?.()).catch(() => {});
      return admitted;
    } catch (error) { input?.destroy?.(); throw error; }
  }
  async function handle(req, res, url) {
    const raw = req.url || '';
    if (raw !== PREFIX && !raw.startsWith(PREFIX + '/') && !raw.startsWith(PREFIX + '?')) return false;
    const origin = req.headers.origin, token = req.headers['x-alorbach-bridge-token'];
    let corsOrigin = '';
    const send = (status, value, extra = {}) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', ...(corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin, Vary: 'Origin' } : {}),
        ...(!req.complete ? { Connection: 'close' } : {}), ...extra });
      res.end(status === 204 ? undefined : JSON.stringify(value));
    };
    if (raw.includes('?') || typeof req.headers.authorization === 'string') { send(403, { success: false, code: 'remotion_not_paired' }); return true; }
    if (req.method === 'OPTIONS') {
      if (typeof origin !== 'string' || !origin || security?.normalizeOrigin(origin) !== origin || !security?.getPairing?.(origin)) {
        send(403, { success: false, code: 'remotion_not_paired' }); return true;
      }
      corsOrigin = origin;
      const method = raw === PREFIX ? 'POST' : raw === PREFIX + '/capabilities' ? 'GET' : '';
      const requestedMethod = req.headers['access-control-request-method'];
      const requestedHeaders = req.headers['access-control-request-headers'];
      const requestedPrivateNetwork = req.headers['access-control-request-private-network'];
      const headersAllowed = requestedHeaders === undefined || (typeof requestedHeaders === 'string' && requestedHeaders.length <= 256 &&
        requestedHeaders.split(',').every(header => ['content-type', 'x-alorbach-bridge-token'].includes(header.trim().toLowerCase())));
      if (!method) { send(404, { success: false, code: 'remotion_job_not_found' }); return true; }
      if ((requestedMethod !== undefined && requestedMethod !== method) || !headersAllowed ||
          (requestedPrivateNetwork !== undefined && requestedPrivateNetwork !== 'true') || req.headers['transfer-encoding'] ||
          !/^(?:0)?$/.test(req.headers['content-length'] || '')) {
        send(400, { success: false, code: 'remotion_preflight_invalid' }); return true;
      }
      send(204, {}, { 'Access-Control-Allow-Methods': `${method}, OPTIONS`,
        'Access-Control-Allow-Headers': 'Content-Type, X-Alorbach-Bridge-Token',
        ...(requestedPrivateNetwork === 'true' ? { 'Access-Control-Allow-Private-Network': 'true' } : {}) });
      return true;
    }
    if (!owner(origin, token)) { send(403, { success: false, code: 'remotion_not_paired' }); return true; }
    corsOrigin = origin;
    if (requirePairing) {
      const pairedOrigin = requirePairing(req, res, security);
      if (!pairedOrigin) return true;
      if (pairedOrigin !== origin) { send(403, { success: false, code: 'remotion_not_paired' }); return true; }
    }
    if (closing) { send(503, { success: false, code: 'remotion_unavailable' }); return true; }
    if (raw === PREFIX + '/capabilities' && req.method === 'GET' && !req.headers['transfer-encoding'] && Number(req.headers['content-length'] || 0) === 0) {
      send(200, { success: true, remotion: availability() }); return true;
    }
    if (raw === PREFIX && req.method === 'POST') {
      // No HTTP flag, successful historical probe or injected project field can
      // enable source execution. Do not consume/retain an unactionable body.
      send(503, { success: false, code: 'remotion_acceptance_required', remotion: availability() }); return true;
    }
    send(raw === PREFIX ? 405 : 404, { success: false, code: raw === PREFIX ? 'method_not_allowed' : 'remotion_job_not_found' });
    return true;
  }
  let closePromise;
  function close() {
    if (!closePromise) {
      closing = true;
      const jobs = [...pending.values()];
      closePromise = (async () => {
        for (const job of jobs) {
          try { jobManager.cancel(job.id, job.identity); }
          catch { unsafe = true; }
        }
        const results = await Promise.allSettled(jobs.map(job => job.promise));
        const workerUnconfirmed = results.some(result => result.status !== 'fulfilled' ||
          result.value?.termination_confirmed !== true || result.value?.quarantined);
        if (workerUnconfirmed || unsafe || renderer.availability().quarantined || registry.availability().quarantined) {
          unsafe = true;
          throw Object.assign(new Error('Remotion shutdown requires confirmed worker termination and cleanup.'), { code: 'REMOTION_SHUTDOWN_UNCONFIRMED' });
        }
        return { ready: true };
      })();
    }
    return closePromise;
  }
  return { handle, availability, close, enqueueGpuProbe, enqueueDevelopmentRender };
}
module.exports = { createRemotionRoutes, remotionConfigFromEnv };

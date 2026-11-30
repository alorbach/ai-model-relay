'use strict';

// Internal only. The owning HTTP coordinator must reserve the shared GPU lane
// before invoking this pipeline; it never publishes the unverified output.
const { PassThrough } = require('stream');
const { prepareInstallation } = require('../sandbox/remotion-registry/lock.cjs');
const { validateRemotionSettings } = require('./render-remotion-sandbox');

function prepareRemotionProject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'package_json,package_lock' ||
      typeof value.package_json !== 'string' || typeof value.package_lock !== 'string') throw new Error('remotion_project_manifest_invalid');
  const prepared = prepareInstallation(value.package_json, value.package_lock, '127.0.0.1', { loopback: true });
  return { paths: prepared.paths, sourceLockSha256: prepared.sourceLockSha256 };
}

async function runRemotionDevelopmentPipeline({ installer, renderer, payload, project, session = {}, input, output }) {
  const normalized = validateRemotionSettings(payload);
  let installation;
  try { installation = prepareRemotionProject(project); }
  catch { input?.destroy?.(); return { success: false, code: 'remotion_project_manifest_invalid', termination_confirmed: true }; }
  if (!normalized || installer?.availability?.().transport !== 'unix' ||
      typeof installer.runDevelopmentInstallation !== 'function' || typeof renderer?.runInstalledDevelopmentStream !== 'function') {
    input?.destroy?.(); return { success: false, code: 'remotion_pipeline_configuration_required', termination_confirmed: true };
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  session.signal?.addEventListener('abort', cancel, { once: true });
  if (session.signal?.aborted) cancel();
  const handoff = new PassThrough({ highWaterMark: 65536 });
  handoff.on('error', () => {});
  let rendered, installed;
  let rendering;
  try {
    // extract_installed consumes the footer AND EOF before Node or Chromium
    // starts. Installer stdout does not end this gate. Only successful
    // installation plus confirmed gateway/container/volume cleanup authorizes
    // EOF. The fresh renderer has --network none and no channel volume.
    rendering = Promise.resolve(renderer.runInstalledDevelopmentStream(normalized, { signal: controller.signal }, handoff, output))
      .then(result => { rendered = result; if (!result.success) controller.abort(); return result; }, () => {
        rendered = { success: false, termination_confirmed: false }; controller.abort(); return rendered;
      });
    installed = await installer.runDevelopmentInstallation(installation, { signal: controller.signal }, input, handoff);
    if (installed.success && installed.termination_confirmed === true && !controller.signal.aborted) handoff.end();
    else { controller.abort(); handoff.destroy(); }
    rendered = await rendering;
    const confirmed = installed.termination_confirmed === true && rendered.termination_confirmed === true;
    if (!confirmed) return { success: false, code: 'remotion_pipeline_termination_unconfirmed', termination_confirmed: false };
    if (!installed.success || !rendered.success) return { success: false, code: session.signal?.aborted ? 'remotion_cancelled' : 'remotion_pipeline_failed', termination_confirmed: true };
    return { ...rendered, development_only: true, content_verified: false, publication_approved: false };
  } catch {
    controller.abort(); handoff.destroy();
    if (rendering) await rendering;
    return { success: false, code: 'remotion_pipeline_failed', termination_confirmed: false };
  } finally {
    session.signal?.removeEventListener('abort', cancel);
    input?.destroy?.(); handoff.destroy();
  }
}

module.exports = { prepareRemotionProject, runRemotionDevelopmentPipeline };

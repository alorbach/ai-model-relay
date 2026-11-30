'use strict';

// Internal only. The owning HTTP coordinator must reserve the shared GPU lane
// before invoking this pipeline; it never publishes the unverified output.
const { createHash } = require('crypto');
const fs = require('fs');
const { tmpdir } = require('os');
const path = require('path');
const { PassThrough, Transform, Writable } = require('stream');
const { pipeline } = require('stream/promises');
const { prepareInstallation } = require('../sandbox/remotion-registry/lock.cjs');
const { validateRemotionSettings, MAX_OUTPUT } = require('./render-remotion-sandbox');

function prepareRemotionProject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'package_json,package_lock' ||
      typeof value.package_json !== 'string' || typeof value.package_lock !== 'string') throw new Error('remotion_project_manifest_invalid');
  const prepared = prepareInstallation(value.package_json, value.package_lock, '127.0.0.1', { loopback: true });
  return { paths: prepared.paths, sourceLockSha256: prepared.sourceLockSha256 };
}

function stageFile(directory, name, limit, controller) {
  const filename = path.join(directory, name);
  const digest = createHash('sha256');
  let size = 0;
  const spool = new Transform({
    transform(chunk, encoding, next) {
      size += chunk.length;
      if (size > limit) return next(new Error('remotion_stage_limit'));
      digest.update(chunk);
      next(null, chunk);
    },
  });
  const stored = pipeline(spool, fs.createWriteStream(filename, { flags: 'wx', mode: 0o600 }), { signal: controller.signal });
  stored.catch(() => controller.abort());
  return {
    filename,
    spool,
    async finish() {
      spool.end();
      await stored;
      return { size, sha256: digest.digest('hex') };
    },
    async cleanup() {
      spool.destroy();
      await stored.catch(() => {});
      await fs.promises.rm(filename, { force: true });
    },
  };
}

async function runLifecycleHandoff(directory, installer, lifecycle, installation, controller, input, handoff) {
  const { CONTRACT, MAX_WIRE } = require('../sandbox/remotion-lifecycle/lifecycle.cjs');
  const staged = stageFile(directory, 'installed-transfer', MAX_WIRE, controller);
  try {
    const installed = await installer.runDevelopmentInstallation(installation, { signal: controller.signal }, input, staged.spool);
    if (!installed.success || installed.termination_confirmed !== true || controller.signal.aborted) return installed;
    const { size, sha256 } = await staged.finish();
    const settings = { contract: CONTRACT, input_size_bytes: size, input_sha256: sha256 };
    const source = fs.createReadStream(staged.filename);
    // The receiver starts project code only after strict import and EOF.
    // Bytes written before lifecycle teardown remain provisional.
    try {
      return await lifecycle.runDevelopmentStream(settings, { signal: controller.signal }, source, handoff);
    } finally {
      await new Promise(resolve => { source.once('close', resolve); source.destroy(); if (source.closed) resolve(); });
    }
  } finally {
    await staged.cleanup();
  }
}

async function deliverDevelopmentArtifact(staged, rendered, output, signal) {
  const { size, sha256 } = await staged.finish();
  if (rendered.mime_type !== 'video/mp4' || size !== rendered.size_bytes || size < 32) return null;
  const artifact = await fs.promises.open(staged.filename, 'r');
  try {
    const header = Buffer.alloc(8);
    const { bytesRead } = await artifact.read(header, 0, header.length, 0);
    const boxSize = header.readUInt32BE(0);
    if (bytesRead !== header.length || header.toString('ascii', 4) !== 'ftyp' || boxSize < 16 || boxSize > size ||
        (await artifact.stat()).size !== size) return null;
    // The receiver is a private development sink. The header, digest and byte
    // count do not replace independent full media verification.
    const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(600000)]);
    boundedSignal.throwIfAborted();
    const sink = new Writable({ write(chunk, encoding, next) { output.write(chunk, next); } });
    const fail = error => sink.destroy(error);
    const closed = () => fail(new Error('remotion_development_sink_closed'));
    if (output.destroyed || output.writableEnded) throw new Error('remotion_development_sink_closed');
    output.once('error', fail);
    output.once('close', closed);
    try {
      await pipeline(artifact.createReadStream({ start: 0, end: size - 1, autoClose: false }), sink, { signal: boundedSignal });
    } finally {
      output.removeListener('error', fail);
      output.removeListener('close', closed);
    }
    return sha256;
  } finally {
    await artifact.close();
  }
}

async function runRemotionDevelopmentPipeline({ installer, renderer, lifecycle, payload, project, session = {}, input, output }) {
  const normalized = validateRemotionSettings(payload);
  let installation;
  try { installation = prepareRemotionProject(project); }
  catch { input?.destroy?.(); return { success: false, code: 'remotion_project_manifest_invalid', termination_confirmed: true }; }
  if (!normalized || installer?.availability?.().transport !== 'unix' ||
      typeof installer.runDevelopmentInstallation !== 'function' || typeof renderer?.runInstalledDevelopmentStream !== 'function' ||
      !output?.write || !output?.destroy ||
      (lifecycle && (lifecycle.availability?.().configured !== true || typeof lifecycle.runDevelopmentStream !== 'function'))) {
    input?.destroy?.(); return { success: false, code: 'remotion_pipeline_configuration_required', termination_confirmed: true };
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  session.signal?.addEventListener('abort', cancel, { once: true });
  if (session.signal?.aborted) cancel();
  const handoff = new PassThrough({ highWaterMark: 65536 });
  handoff.on('error', () => {});
  let rendered, installed;
  let rendering, directory, artifact, renderingStarted = false, installationStarted = false;
  try {
    controller.signal.throwIfAborted();
    directory = await fs.promises.mkdtemp(path.join(tmpdir(), 'relay-remotion-dev-'));
    artifact = stageFile(directory, 'rendered-artifact', MAX_OUTPUT, controller);
    // extract_installed consumes the footer AND EOF before Node or Chromium
    // starts. Installer stdout does not end this gate. Only successful
    // installation plus confirmed gateway/container/volume cleanup authorizes
    // EOF. The fresh renderer has --network none and no channel volume.
    renderingStarted = true;
    rendering = Promise.resolve(renderer.runInstalledDevelopmentStream(normalized, { signal: controller.signal }, handoff, artifact.spool))
      .then(result => { rendered = result; if (!result.success) controller.abort(); return result; }, () => {
        rendered = { success: false, termination_confirmed: false }; controller.abort(); return rendered;
      });
    installationStarted = true;
    installed = lifecycle
      ? await runLifecycleHandoff(directory, installer, lifecycle, installation, controller, input, handoff)
      : await installer.runDevelopmentInstallation(installation, { signal: controller.signal }, input, handoff);
    if (installed.success && installed.termination_confirmed === true && !controller.signal.aborted) handoff.end();
    else { controller.abort(); handoff.destroy(); }
    rendered = await rendering;
    const confirmed = installed.termination_confirmed === true && rendered.termination_confirmed === true;
    if (!confirmed) return { success: false, code: 'remotion_pipeline_termination_unconfirmed', termination_confirmed: false };
    if (!installed.success || !rendered.success || controller.signal.aborted) return { success: false, code: session.signal?.aborted ? 'remotion_cancelled' : 'remotion_pipeline_failed', termination_confirmed: true };
    const sha256 = await deliverDevelopmentArtifact(artifact, rendered, output, controller.signal);
    if (!sha256) return { success: false, code: 'remotion_output_invalid', termination_confirmed: true };
    return { ...rendered, sha256, development_only: true, content_verified: false, publication_approved: false };
  } catch {
    controller.abort(); handoff.destroy();
    if (rendering) await rendering;
    return { success: false, code: session.signal?.aborted ? 'remotion_cancelled' : 'remotion_pipeline_failed',
      termination_confirmed: (!renderingStarted || rendered?.termination_confirmed === true) &&
        (!installationStarted || installed?.termination_confirmed === true) };
  } finally {
    session.signal?.removeEventListener('abort', cancel);
    input?.destroy?.(); handoff.destroy();
    if (artifact) await artifact.cleanup();
    if (directory) await fs.promises.rmdir(directory);
  }
}

module.exports = { prepareRemotionProject, runRemotionDevelopmentPipeline };

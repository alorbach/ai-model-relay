'use strict';
const assert = require('assert');
const fs = require('fs');
const { Readable, Writable } = require('stream');
const { prepareRemotionProject, runRemotionDevelopmentPipeline } = require('../src/remotion-development-pipeline');
const project = { package_json: fs.readFileSync(require.resolve('../sandbox/remotion/package.json'), 'utf8'),
  package_lock: fs.readFileSync(require.resolve('../sandbox/remotion/package-lock.json'), 'utf8') };
const payload = { upload_id: '00000000-0000-4000-8000-000000000001', composition_id: 'Test' };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  assert.ok(prepareRemotionProject(project).paths.length > 20);
  assert.throws(() => prepareRemotionProject({ ...project, registry: 'https://evil.test' }));
  assert.throws(() => prepareRemotionProject({ ...project, package_lock: '{}' }));
  for (const mode of ['success', 'install-failure', 'cleanup-unconfirmed', 'render-unconfirmed']) {
    let cleanup, installerEnded = false, renderedAfterEof = false, observedBytes = 0;
    const cleanupReady = new Promise(resolve => { cleanup = resolve; });
    const installer = {
      availability: () => ({ transport: 'unix' }),
      async runDevelopmentInstallation(settings, session, input, target) {
        assert.strictEqual(settings.sourceLockSha256, prepareRemotionProject(project).sourceLockSha256);
        for await (const _ of input) {}
        // More than any one pipe buffer: both workers must remain streaming.
        for (let index = 0; index < 32; index++) await new Promise((resolve, reject) => target.write(Buffer.alloc(65536, 1), error => error ? reject(error) : resolve()));
        installerEnded = true;
        await cleanupReady;
        return { success: mode !== 'install-failure', termination_confirmed: mode !== 'cleanup-unconfirmed' };
      },
    };
    const renderer = { async runInstalledDevelopmentStream(settings, session, source, target) {
      try {
        for await (const chunk of source) observedBytes += chunk.length;
        renderedAfterEof = true;
        target.write(Buffer.from('private mock media'));
        return { success: true, termination_confirmed: mode !== 'render-unconfirmed' };
      } catch { return { success: false, termination_confirmed: true }; }
    } };
    const outputBytes = [];
    const output = new Writable({ write(chunk, encoding, next) { outputBytes.push(chunk); next(); } });
    const pending = runRemotionDevelopmentPipeline({ installer, renderer, payload, project, input: Readable.from(['zip']), output });
    while (!installerEnded) await delay(1);
    assert.strictEqual(renderedAfterEof, false, 'Project may not execute while installation cleanup is pending');
    assert.strictEqual(outputBytes.length, 0);
    cleanup();
    const result = await pending;
    assert.strictEqual(result.success, mode === 'success', mode);
    assert.strictEqual(result.termination_confirmed, !['cleanup-unconfirmed', 'render-unconfirmed'].includes(mode), mode);
    if (mode === 'success') {
      assert.strictEqual(observedBytes, 2 * 1024 ** 2);
      assert.strictEqual(result.content_verified, false);
      assert.strictEqual(result.publication_approved, false);
    }
    if (mode === 'install-failure' || mode === 'cleanup-unconfirmed') assert.strictEqual(renderedAfterEof, false);
    output.destroy();
  }
  let cancelled = false;
  const result = await runRemotionDevelopmentPipeline({ project, payload, input: Readable.from(['zip']), output: new Writable({ write(chunk, encoding, next) { next(); } }),
    installer: { availability: () => ({ transport: 'unix' }), async runDevelopmentInstallation(settings, session) {
      if (!session.signal.aborted) await new Promise(resolve => session.signal.addEventListener('abort', resolve, { once: true }));
      cancelled = true; return { success: false, termination_confirmed: true };
    } },
    renderer: { async runInstalledDevelopmentStream() { return { success: false, termination_confirmed: true }; } },
  });
  assert.strictEqual(cancelled, true, 'Early renderer failure cancels the installer');
  assert.strictEqual(result.success, false);
  console.log('Remotion streamed install/render handoff, EOF cleanup barrier, cancellation and termination evidence tests passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

'use strict';
const assert = require('assert');
const { createHash } = require('crypto');
const fs = require('fs');
const { Readable, Writable } = require('stream');
const { prepareRemotionProject, runRemotionDevelopmentPipeline } = require('../src/remotion-development-pipeline');
const project = { package_json: fs.readFileSync(require.resolve('../sandbox/remotion/package.json'), 'utf8'),
  package_lock: fs.readFileSync(require.resolve('../sandbox/remotion/package-lock.json'), 'utf8') };
const payload = { upload_id: '00000000-0000-4000-8000-000000000001', composition_id: 'Test' };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const media = Buffer.alloc(40);
media.writeUInt32BE(24, 0);
media.write('ftypisom', 4);
(async () => {
  assert.ok(prepareRemotionProject(project).paths.length > 20);
  assert.throws(() => prepareRemotionProject({ ...project, registry: 'https://evil.test' }));
  assert.throws(() => prepareRemotionProject({ ...project, package_lock: '{}' }));
  for (const mode of ['success', 'install-failure', 'cleanup-unconfirmed', 'render-unconfirmed', 'render-failure', 'wrong-size', 'wrong-header', 'cancel-render-cleanup']) {
    let cleanup, installerEnded = false, renderedAfterEof = false, observedBytes = 0;
    const cleanupReady = new Promise(resolve => { cleanup = resolve; });
    let rendererWrote, rendererTeardown;
    const staged = new Promise(resolve => { rendererWrote = resolve; });
    const readyToFinish = new Promise(resolve => { rendererTeardown = resolve; });
    const controller = new AbortController();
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
        await new Promise((resolve, reject) => target.write(mode === 'wrong-header' ? Buffer.alloc(media.length) : media,
          error => error ? reject(error) : resolve()));
        rendererWrote();
        await readyToFinish;
        return { success: mode !== 'render-failure', termination_confirmed: mode !== 'render-unconfirmed',
          mime_type: 'video/mp4', size_bytes: media.length + Number(mode === 'wrong-size') };
      } catch { return { success: false, termination_confirmed: true }; }
    } };
    const outputBytes = [];
    const output = new Writable({ write(chunk, encoding, next) { outputBytes.push(chunk); next(); } });
    const pending = runRemotionDevelopmentPipeline({ installer, renderer, payload, project, session: { signal: controller.signal },
      input: Readable.from(['zip']), output });
    while (!installerEnded) await delay(1);
    assert.strictEqual(renderedAfterEof, false, 'Project may not execute while installation cleanup is pending');
    assert.strictEqual(outputBytes.length, 0);
    cleanup();
    if (!['install-failure', 'cleanup-unconfirmed'].includes(mode)) {
      await Promise.race([staged, pending.then(() => { throw new Error('Renderer failed before staging'); })]);
      assert.strictEqual(outputBytes.length, 0, 'The private sink must remain empty during renderer teardown');
      if (mode === 'cancel-render-cleanup') controller.abort();
      rendererTeardown();
    }
    const result = await pending;
    assert.strictEqual(result.success, mode === 'success', mode);
    assert.strictEqual(result.termination_confirmed, !['cleanup-unconfirmed', 'render-unconfirmed'].includes(mode), mode);
    if (mode === 'success') {
      assert.strictEqual(observedBytes, 2 * 1024 ** 2);
      assert.strictEqual(result.content_verified, false);
      assert.strictEqual(result.publication_approved, false);
      assert.strictEqual(result.sha256, createHash('sha256').update(media).digest('hex'));
      assert.deepStrictEqual(Buffer.concat(outputBytes), media);
    } else {
      assert.strictEqual(outputBytes.length, 0, mode);
    }
    if (mode === 'cancel-render-cleanup') assert.strictEqual(result.code, 'remotion_cancelled');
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
  for (const mode of ['success', 'install-failure', 'lifecycle-failure', 'lifecycle-unconfirmed']) {
    let lifecycleStarted = false, imported = false, teardown;
    const teardownReady = new Promise(resolve => { teardown = resolve; });
    let reachedTeardown;
    const beforeTeardown = new Promise(resolve => { reachedTeardown = resolve; });
    const dataset = Buffer.alloc(128 * 1024, 7);
    const result = runRemotionDevelopmentPipeline({ payload, project, input: Readable.from(['zip']),
      output: new Writable({ write(chunk, encoding, next) { next(); } }),
      installer: {
        availability: () => ({ transport: 'unix' }),
        async runDevelopmentInstallation(settings, session, input, target) {
          for await (const _ of input) {}
          await new Promise((resolve, reject) => target.write(dataset, error => error ? reject(error) : resolve()));
          assert.strictEqual(lifecycleStarted, false);
          return { success: mode !== 'install-failure', termination_confirmed: true };
        },
      },
      lifecycle: {
        availability: () => ({ configured: true, operational: false }),
        async runDevelopmentStream(settings, session, source, target) {
          lifecycleStarted = true;
          assert.strictEqual(settings.input_size_bytes, dataset.length);
          assert.strictEqual(settings.input_sha256, createHash('sha256').update(dataset).digest('hex'));
          const chunks = [];
          for await (const chunk of source) chunks.push(chunk);
          assert.deepStrictEqual(Buffer.concat(chunks), dataset);
          await new Promise((resolve, reject) => target.write('opaque package tree', error => error ? reject(error) : resolve()));
          reachedTeardown();
          await teardownReady;
          return { success: mode === 'success', termination_confirmed: mode !== 'lifecycle-unconfirmed' };
        },
      },
      renderer: {
        async runInstalledDevelopmentStream(settings, session, source, target) {
          try {
            const chunks = [];
            for await (const chunk of source) chunks.push(chunk);
            assert.strictEqual(Buffer.concat(chunks).toString(), 'opaque package tree');
            imported = true;
            await new Promise((resolve, reject) => target.write(media, error => error ? reject(error) : resolve()));
            return { success: true, termination_confirmed: true, mime_type: 'video/mp4', size_bytes: media.length };
          } catch {
            return { success: false, termination_confirmed: true };
          }
        },
      },
    });
    if (mode !== 'install-failure') {
      await Promise.race([beforeTeardown, result.then(() => { throw new Error('Lifecycle did not reach teardown'); })]);
      assert.strictEqual(imported, false);
      teardown();
    }
    const outcome = await result;
    assert.strictEqual(lifecycleStarted, mode !== 'install-failure');
    assert.strictEqual(imported, mode === 'success');
    assert.strictEqual(outcome.success, mode === 'success');
    assert.strictEqual(outcome.termination_confirmed, mode !== 'lifecycle-unconfirmed');
  }
  console.log('Remotion streamed install/render handoff, EOF cleanup barrier, cancellation and termination evidence tests passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

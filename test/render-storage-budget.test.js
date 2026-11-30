'use strict';

const assert = require('assert');
const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Readable } = require('stream');
const { once } = require('events');
const { RenderStorageBudget } = require('../src/render-storage-budget');
const { RenderUploadStore } = require('../src/render-upload-store');
const { RenderArtifactStore } = require('../src/render-artifact-store');
const { createServer } = require('../src/server');
const { createBlenderRoutes } = require('../src/render-blender-routes');
const relaySettings = require('../src/relay-settings');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const owner = { principal: 'owner', origin: 'https://paired.example' };
const upload = (store, size) => store.create({ ...owner, totalBytes: size, sha256: hash('x'.repeat(size)) });
const declaration = (maxOutputBytes = 4) => ({ owner: 'owner', jobId: crypto.randomUUID(), inputs: [{ sizeBytes: 1, sha256: hash('x') }], maxOutputBytes });
const request = entry => ({ id: entry.id, owner: 'owner', jobId: entry.jobId });
const rejectQuota = promise => assert.rejects(promise, error => error.code === 'LIMIT_EXCEEDED');

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'render-budget-'));
  const opened = new Set();
  const openUpload = async (name, extra = {}) => {
    const store = await RenderUploadStore.open({ root: path.join(temporary, name), ...extra });
    opened.add(store); return store;
  };
  const openArtifact = async (name, extra = {}) => {
    const store = await RenderArtifactStore.open({ root: path.join(temporary, name), privateRootConfirmed: true, ...extra });
    opened.add(store); return store;
  };
  const close = async store => { await store.close(); opened.delete(store); };
  const now = Date.now;
  try {
    // The standalone APIs admit a mutation synchronously before a subsequent
    // close() call. Optional coordination must not add a microtask without a
    // budget and silently reverse that established queue ordering.
    const orderedUploads = await openUpload('ordered-uploads');
    const firstCreate = upload(orderedUploads, 1);
    const uploadClose = close(orderedUploads);
    const createdBeforeClose = await firstCreate;
    await uploadClose;
    const restoredOrderedUploads = await openUpload('ordered-uploads');
    assert.equal((await restoredOrderedUploads.status({ ...owner, id: createdBeforeClose.id })).totalBytes, 1);
    await close(restoredOrderedUploads);
    const orderedArtifacts = await openArtifact('ordered-artifacts');
    const firstReserve = orderedArtifacts.reserve(declaration());
    const artifactClose = close(orderedArtifacts);
    const reservedBeforeClose = await firstReserve;
    await artifactClose;
    const restoredOrderedArtifacts = await openArtifact('ordered-artifacts');
    assert.equal((await restoredOrderedArtifacts.status(request(reservedBeforeClose))).reservedBytes, 5);
    await close(restoredOrderedArtifacts);

    // With a shared budget, shutdown may win while recovery is pending. Neither
    // API may allocate after its root lock has been released.
    for (const kind of ['uploads', 'artifacts']) for (const recovered of [false, true]) {
      const closingBudget = new RenderStorageBudget({ maxTotalBytes: 10 });
      const closingStore = kind === 'uploads'
        ? await openUpload('closing-' + kind + recovered, { storageBudget: closingBudget })
        : await openArtifact('closing-' + kind + recovered, { storageBudget: closingBudget });
      let finishRecovery;
      closingBudget.initializeWith(() => recovered ? Promise.resolve() : new Promise(resolve => { finishRecovery = resolve; }));
      if (recovered) await closingBudget.ready();
      const allocation = kind === 'uploads' ? upload(closingStore, 1) : closingStore.reserve(declaration());
      if (!recovered) await new Promise(resolve => setImmediate(resolve));
      await close(closingStore);
      finishRecovery?.();
      await assert.rejects(allocation, error => error.code === 'STORE_CLOSED');
      assert.equal(closingBudget.total(), 0, 'shutdown cannot leak or commit a pending allocation');
      assert(!(await fs.readdir(closingStore.root)).some(name => /^[0-9a-f-]{36}$/.test(name)));
    }

    // Recover BOTH stores before admission, including when the second root is
    // slow. Existing over-budget data remains available after a limit decrease.
    let oldUploads = await openUpload('recovery-uploads');
    const retainedUpload = await upload(oldUploads, 4);
    let oldArtifacts = await openArtifact('recovery-artifacts');
    const retainedArtifact = await oldArtifacts.reserve(declaration(5));
    await close(oldUploads); await close(oldArtifacts);
    const recovery = new RenderStorageBudget({ maxTotalBytes: 9 });
    const recoveredUploads = await openUpload('recovery-uploads', { storageBudget: recovery });
    let releaseRecovery;
    const barrier = new Promise(resolve => { releaseRecovery = resolve; });
    let recoveredArtifacts;
    recovery.initializeWith(async () => {
      await barrier;
      recoveredArtifacts = await openArtifact('recovery-artifacts', { storageBudget: recovery });
    });
    let settled = false;
    const pending = upload(recoveredUploads, 1).finally(() => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'admission waits for all configured roots');
    releaseRecovery();
    await rejectQuota(pending);
    assert.equal(recovery.total(), 10);
    assert.equal((await recoveredUploads.status({ ...owner, id: retainedUpload.id })).totalBytes, 4);
    assert.equal((await recoveredArtifacts.status(request(retainedArtifact))).reservedBytes, 6);
    await recoveredArtifacts.remove(request(retainedArtifact));
    assert.equal(recovery.total(), 4);
    await close(recoveredUploads); await close(recoveredArtifacts);

    // Independent store queues race for one synchronous shared allowance.
    let maximum = 10;
    const budget = new RenderStorageBudget({ getMaxTotalBytes: () => maximum });
    let uploads, artifacts;
    budget.initializeWith(async () => {
      [uploads, artifacts] = await Promise.all([
        openUpload('race-uploads', { storageBudget: budget }),
        openArtifact('race-artifacts', { storageBudget: budget }),
      ]);
    });
    await budget.ready();
    const raced = await Promise.allSettled([upload(uploads, 6), artifacts.reserve(declaration())]);
    assert.equal(raced.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(raced.find(result => result.status === 'rejected').reason.code, 'LIMIT_EXCEEDED');
    for (const result of raced) if (result.status === 'fulfilled') {
      if (result.value.jobId) await artifacts.remove(request(result.value));
      else await uploads.remove({ ...owner, id: result.value.id });
    }
    assert.equal(budget.total(), 0);
    const decl = declaration(7);
    const [entry, retry] = await Promise.all([artifacts.reserve(decl), artifacts.reserve(decl)]);
    assert.equal(entry.id, retry.id);
    assert.equal(budget.total(), 8, 'idempotent retry must not charge twice');
    await artifacts.writeInput(request(entry), 0, Readable.from([Buffer.from('x')]));
    const worker = await artifacts.acquireWorker(request(entry));
    maximum = 2;
    await rejectQuota(upload(uploads, 1));
    // Already admitted publication may shrink its charge while over budget.
    await artifacts.publishOutput(request(entry), worker, { stream: Readable.from([Buffer.from('ok')]) });
    assert.equal(budget.total(), 3);
    await artifacts.releaseWorker(request(entry), worker);
    maximum = 10;
    const extra = await upload(uploads, 7);
    assert.equal(budget.total(), 10);
    await rejectQuota(upload(uploads, 1));

    // A filesystem deletion failure cannot create capacity while bytes remain.
    const originalRm = fs.rm;
    fs.rm = async (target, options) => {
      if (target === path.join(uploads.root, '.deleted-' + extra.id)) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return originalRm(target, options);
    };
    try {
      await assert.rejects(uploads.remove({ ...owner, id: extra.id }), error => error.code === 'EBUSY');
      assert.equal(budget.total(), 10);
      await assert.rejects(upload(uploads, 1), error => error.code === 'EBUSY');
      assert.equal(budget.total(), 10, 'failed automatic cleanup must not free capacity');
    }
    finally { fs.rm = originalRm; }
    assert.equal(budget.total(), 10);
    assert.equal(await uploads.cleanup(), 1, 'tombstone cleanup retries even before TTL');
    assert.equal(budget.total(), 3);
    // The same failure path is protected for artifact bytes.
    fs.rm = async (target, options) => {
      if (target === path.join(artifacts.root, '.deleted-' + entry.id)) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return originalRm(target, options);
    };
    try { await assert.rejects(artifacts.remove(request(entry)), error => error.code === 'EBUSY'); }
    finally { fs.rm = originalRm; }
    assert.equal(budget.total(), 3);
    assert.equal(await artifacts.cleanup(), 1);
    assert.equal(budget.total(), 0);
    await close(uploads); await close(artifacts);

    // TTL is snapshotted at upload/reservation creation. A later setting change
    // cannot shorten a queued worker's artifact retention or evict readers.
    let clock = now(), ttl = 100;
    Date.now = () => clock;
    const sweeping = new RenderStorageBudget({ maxTotalBytes: 6 });
    let sweepUploads, sweepArtifacts;
    sweeping.initializeWith(async () => {
      [sweepUploads, sweepArtifacts] = await Promise.all([
        openUpload('sweep-uploads', { storageBudget: sweeping, getTtlMs: () => 100 }),
        openArtifact('sweep-artifacts', { storageBudget: sweeping, getTtlMs: () => 100 }),
      ]);
    });
    await sweeping.ready();
    const expiredArtifact = await sweepArtifacts.reserve(declaration());
    assert.equal(sweeping.total(), 5);
    clock += 101;
    await upload(sweepUploads, 6);
    assert.equal(sweeping.total(), 6, 'upload allocation sweeps expired artifacts first');
    await assert.rejects(sweepArtifacts.status(request(expiredArtifact)), error => error.code === 'NOT_FOUND');
    clock += 101;
    await sweepArtifacts.reserve(declaration());
    assert.equal(sweeping.total(), 5, 'artifact allocation sweeps expired uploads first');
    assert.equal(sweepUploads.entries.size, 0);
    await close(sweepUploads); await close(sweepArtifacts);

    const leases = new RenderStorageBudget({ maxTotalBytes: 20 });
    let leasedUploads, leasedArtifacts;
    leases.initializeWith(async () => {
      [leasedUploads, leasedArtifacts] = await Promise.all([
        openUpload('leased-uploads', { storageBudget: leases, getTtlMs: () => ttl }),
        openArtifact('leased-artifacts', { storageBudget: leases, getTtlMs: () => ttl }),
      ]);
    });
    await leases.ready();
    const pinned = await upload(leasedUploads, 1);
    const uploadRequest = { ...owner, id: pinned.id };
    await leasedUploads.putChunk({ ...uploadRequest, index: 0, size: 1, sha256: hash('x'), stream: Readable.from([Buffer.from('x')]) });
    await leasedUploads.finalize(uploadRequest);
    const capability = await leasedUploads.createJobCapability();
    await leasedUploads.pin(uploadRequest, capability);
    const work = await leasedArtifacts.reserve(declaration());
    await leasedArtifacts.writeInput(request(work), 0, Readable.from([Buffer.from('x')]));
    const activeWorker = await leasedArtifacts.acquireWorker(request(work));
    ttl = 1;
    clock += 101;
    assert.equal(await leasedUploads.cleanup(), 0);
    assert.equal(await leasedArtifacts.cleanup(), 0);
    assert.equal(leases.total(), 6, 'expired active leases remain charged');
    await rejectQuota(upload(leasedUploads, 15));
    assert.equal(leases.total(), 6, 'cross-store pre-admission cleanup protects active leases and workers');
    const published = await leasedArtifacts.publishOutput(request(work), activeWorker, { stream: Readable.from([Buffer.from('ok')]) });
    assert.equal(published.expiresAt, clock + 100, 'publication retains reservation TTL snapshot');
    await leasedArtifacts.releaseWorker(request(work), activeWorker);
    const reader = await leasedArtifacts.openArtifactStream(request(work));
    const uploadReader = await leasedUploads.openLeaseReadStream(uploadRequest, capability);
    await leasedUploads.releaseLease(uploadRequest, capability);
    clock += 101;
    assert.equal(await leasedArtifacts.cleanup(), 0);
    assert.equal(await leasedUploads.cleanup(), 0);
    assert.equal(leases.total(), 4, 'active readers prevent reclamation');
    await Promise.all([reader, uploadReader].map(async stream => { const closed = once(stream, 'close'); stream.destroy(); await closed; }));
    assert.equal(await leasedUploads.cleanup(), 1);
    assert.equal(await leasedArtifacts.cleanup(), 1);
    assert.equal(leases.total(), 0);
    await close(leasedUploads); await close(leasedArtifacts);
    Date.now = now;

    // Verify the actual server wires both roots before even an upload-only
    // request. Large logical reservations need no multi-GiB fixture files.
    const seeded = await openArtifact('server-artifacts', { maxWorkspaceBytes: 41 * 1024 ** 3, maxOwnerBytes: 50 * 1024 ** 3 });
    await seeded.reserve(declaration(40 * 1024 ** 3));
    await close(seeded);
    let storedSettings = relaySettings.normalizeBlender();
    const server = createServer({
      security: { MAX_BODY_BYTES: 12 * 1024 ** 2, isLocalAddress: () => true, normalizeOrigin: value => value,
        getPairing: () => ({ token: 'paired' }), validateBridgeToken: (origin, token) => origin === owner.origin && token === 'paired' },
      relaySettings: { ...relaySettings, settings: () => ({ ...relaySettings.settings(), blender: storedSettings }) },
      backends: {}, statusCache: {}, backgroundRefresh: false,
      renderUploads: { enabled: true, root: path.join(temporary, 'server-uploads'), privateRootConfirmed: true },
      blenderSandbox: { enabled: true, artifactRoot: path.join(temporary, 'server-artifacts'), artifactPrivateRootConfirmed: true },
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    async function httpUpload() {
      const body = JSON.stringify({ total_bytes: 11 * 1024 ** 3, sha256: hash('logical-reservation') });
      const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/relay/render/uploads`, {
        method: 'POST', headers: { Origin: owner.origin, 'X-Alorbach-Bridge-Token': 'paired', 'Content-Type': 'application/json' }, body,
      });
      return { status: response.status, body: await response.json() };
    }
    try {
      const refused = await httpUpload();
      assert.equal(refused.status, 429);
      assert.equal(refused.body.code, 'upload_quota');
      storedSettings = relaySettings.normalizeBlender({ storage: { max_total_bytes: 100 * 1024 ** 3 } });
      assert.equal((await httpUpload()).status, 201, 'persisted budget changes apply without restart');
    } finally { await server.prepareShutdown(); }

    // Terminal metadata no longer occupies the 32 active-job slots. The
    // separate 4096 bound rejects new work without evicting promised results.
    const manager = { running: new Map(), queue: [], cancel: () => false,
      enqueue: metadata => ({ id: metadata.requestId, promise: Promise.resolve({ success: true, frames: [{ index: 1, data: Buffer.from('x') }] }) }) };
    const routes = createBlenderRoutes({ config: { enabled: true, labTrustedPythonOnly: true, dockerExecutable: process.execPath, imageId: 'sha256:' + 'a'.repeat(64) },
      jobManager: manager, security: {}, requirePairing: () => owner.origin });
    const prefix = '/v1/relay/jobs/render/blender';
    async function callRoute(id, method = 'POST', url = prefix, target = routes, payload = { script: 'pass', frames: 1 }, token = 'paired') {
      const body = method === 'POST' && url === prefix ? Buffer.from(JSON.stringify({ request_id: id, payload })) : Buffer.alloc(0);
      const req = Readable.from([body]);
      Object.assign(req, { url, method, headers: { origin: owner.origin, 'x-alorbach-bridge-token': token, 'content-type': 'application/json', 'content-length': body.length } });
      const result = {};
      const res = { setHeader() {}, writeHead(status) { result.status = status; }, end(bytes) { result.body = JSON.parse(bytes); } };
      await target.handle(req, res, new URL(url, 'http://localhost'));
      return result;
    }
    let first;
    try {
      for (let index = 0; index < 4096; index++) {
        const admitted = await callRoute('terminal-' + index);
        assert.equal(admitted.status, 202, `terminal job ${index} must not occupy an active slot`);
        first ||= admitted;
      }
      assert.equal((await callRoute('overflow')).status, 429);
      const retained = await callRoute('', 'GET', first.body.job.status_url);
      assert.equal(retained.status, 200);
      assert.equal(retained.body.job.artifacts.length, 1, 'metadata pressure must preserve retained artifacts');
    } finally { await routes.close(); }

    // A scheduler promise rejection follows the same snapshotted terminal TTL
    // as normal results, for both inline and upload-backed jobs.
    let rejectedClock = now();
    Date.now = () => rejectedClock;
    const rejectedRoutes = createBlenderRoutes({
      config: { enabled: true, labTrustedPythonOnly: true, dockerExecutable: process.execPath, imageId: 'sha256:' + 'a'.repeat(64),
        artifactRoot: path.join(temporary, 'rejected-artifacts'), artifactPrivateRootConfirmed: true },
      jobManager: { ...manager, enqueue: metadata => ({ id: metadata.requestId, promise: Promise.reject(new Error('scheduler failed')) }) },
      security: {}, requirePairing: () => owner.origin,
      getBlenderSettings: () => relaySettings.normalizeBlender({ storage: { retention_ms: 3600000 } }),
      uploads: { pin: async () => ({ sizeBytes: 1, release: async () => {} }) },
    });
    try {
      const rejectedInline = await callRoute('rejected-inline', 'POST', prefix, rejectedRoutes);
      const rejectedStream = await callRoute('rejected-stream', 'POST', prefix, rejectedRoutes, {
        upload_id: crypto.randomUUID(), input_type: 'blend', frame_end: 1,
      });
      assert.equal(rejectedInline.status, 202);
      assert.equal(rejectedStream.status, 202);
      await new Promise(resolve => setImmediate(resolve));
      for (const result of [rejectedInline, rejectedStream]) {
        const terminal = await callRoute('', 'GET', result.body.job.status_url, rejectedRoutes);
        assert.equal(terminal.body.job.code, 'blender_internal_error');
        assert.equal(terminal.body.retention_ms, 3600000);
      }
      rejectedClock += 3600001;
      for (const result of [rejectedInline, rejectedStream]) {
        assert.equal((await callRoute('', 'GET', result.body.job.status_url, rejectedRoutes)).status, 404,
          'scheduler rejection must expire after its one-hour snapshot, not the 24-hour default');
      }
    } finally { await rejectedRoutes.close(); Date.now = now; }

    // Even inline jobs must wait for every shared storage participant. Exercise
    // failure of a different, exclusively locked root before pin or enqueue.
    const lockedParticipant = await openArtifact('locked-encode-participant');
    for (const kind of ['inline', 'stream']) for (const outcome of ['ready', 'failed', 'shutdown', 'shutdown-after-open']) {
      let pins = 0, enqueued = 0, releaseReady;
      const barrierBudget = new RenderStorageBudget();
      const readiness = new Promise(resolve => { releaseReady = resolve; });
      let barrierRoutes;
      barrierBudget.initializeWith(async () => {
        if (outcome === 'shutdown-after-open') await barrierRoutes.initializeStorage();
        await readiness;
        if (outcome === 'failed') await RenderArtifactStore.open({ root: lockedParticipant.root, privateRootConfirmed: true });
      });
      barrierRoutes = createBlenderRoutes({
        config: { enabled: true, labTrustedPythonOnly: true, dockerExecutable: process.execPath, imageId: 'sha256:' + 'a'.repeat(64),
          artifactRoot: path.join(temporary, 'admission-' + kind + '-' + outcome), artifactPrivateRootConfirmed: true },
        storageBudget: barrierBudget,
        jobManager: { ...manager, enqueue: metadata => { enqueued++; return manager.enqueue(metadata); } },
        security: {}, requirePairing: () => owner.origin,
        uploads: { pin: async () => { pins++; return { sizeBytes: 1, release: async () => {} }; } },
      });
      const payload = kind === 'inline' ? { script: 'pass', frames: 1 } : { upload_id: crypto.randomUUID(), input_type: 'blend', frame_end: 1 };
      let responded = false;
      const response = callRoute('await-all-roots', 'POST', prefix, barrierRoutes, payload).then(result => { responded = true; return result; });
      try {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(responded, false, 'render admission must wait for recovery');
        assert.equal(pins, 0, 'source must not be pinned before all roots recover');
        assert.equal(enqueued, 0, 'GPU job must not be accepted before all roots recover');
        if (outcome.startsWith('shutdown')) await barrierRoutes.close();
        releaseReady();
        const completed = await response;
        assert.equal(completed.status, outcome === 'ready' ? 202 : 503, kind + ': ' + outcome);
        assert.equal(enqueued, outcome === 'ready' ? 1 : 0);
        assert.equal(pins, outcome === 'ready' && kind === 'stream' ? 1 : 0);
        if (outcome.startsWith('shutdown')) {
          assert.throws(() => barrierRoutes.initializeStorage(), /shutdown/,
            'a late initializer cannot reopen storage after shutdown');
        }
      } finally { releaseReady(); await response; await barrierRoutes.close(); }
    }
    await close(lockedParticipant);

    // A storage cleanup fault blocks new work/downloads, while authenticated
    // owners can still observe and stop their queued or running GPU work.
    const completions = new Map();
    let cancelled = 0;
    const controlManager = { running: new Map(), queue: [],
      enqueue(metadata) {
        const id = metadata.requestId;
        const item = { id, status: completions.size ? 'queued' : 'running' };
        if (item.status === 'running') this.running.set(id, item); else this.queue.push(item);
        return { id, promise: new Promise(resolve => completions.set(id, resolve)) };
      },
      cancel(id) {
        const complete = completions.get(id);
        if (!complete) return false;
        cancelled++;
        this.queue = this.queue.filter(item => item.id !== id);
        this.running.delete(id); completions.delete(id);
        complete({ success: false, category: 'cancelled', termination_confirmed: true });
        return true;
      },
    };
    const replayUploadId = crypto.randomUUID();
    const replayPayload = { upload_id: replayUploadId, input_type: 'python' };
    let controlPins = 0;
    const faultBudget = new RenderStorageBudget();
    faultBudget.initializeWith(() => Promise.resolve());
    const faultRoutes = createBlenderRoutes({
      config: { enabled: true, labTrustedPythonOnly: true, dockerExecutable: process.execPath, imageId: 'sha256:' + 'a'.repeat(64),
        artifactRoot: path.join(temporary, 'fault-controls'), artifactPrivateRootConfirmed: true },
      jobManager: controlManager, storageBudget: faultBudget, security: {}, requirePairing: () => owner.origin,
      uploads: { pin: async ({ id }) => {
        controlPins++;
        if (id === replayUploadId) return { sizeBytes: 1, release: async () => {} };
        return { sizeBytes: 256 * 1024 ** 2 + 1, release: async () => { throw new Error('lease cleanup failed'); } };
      } },
    });
    const controlled = [await callRoute('running-control', 'POST', prefix, faultRoutes), await callRoute('queued-control', 'POST', prefix, faultRoutes),
      await callRoute('stream-control', 'POST', prefix, faultRoutes, replayPayload)];
    const controlStore = await faultRoutes.initializeStorage();
    assert(controlled.every(result => result.status === 202));
    const failedPreparation = await callRoute('cause-fault', 'POST', prefix, faultRoutes, { upload_id: crypto.randomUUID(), input_type: 'python' });
    assert.equal(failedPreparation.status, 413);
    assert.equal((await callRoute('new-after-fault', 'POST', prefix, faultRoutes)).status, 503);
    assert.equal((await callRoute('new-stream-after-fault', 'POST', prefix, faultRoutes, replayPayload)).status, 503);
    const pinsAtFault = controlPins;
    for (const [index, result] of controlled.entries()) {
      const statusUrl = result.body.job.status_url;
      const requestId = ['running-control', 'queued-control', 'stream-control'][index];
      const payload = index === 2 ? replayPayload : { script: 'pass', frames: 1 };
      const replay = await callRoute(requestId, 'POST', prefix, faultRoutes, payload);
      assert.equal(replay.status, 202, 'known identical request must replay after a storage fault');
      assert.equal(replay.body.replayed, true);
      assert.equal(replay.body.job.id, result.body.job.id);
      assert.equal(controlPins, pinsAtFault, 'replay must not acquire another source lease');
      assert.equal(completions.size, 3 - index, 'replay must not enqueue another job');
      const conflictPayload = index === 2 ? { ...payload, frame_end: 2 } : { ...payload, script: 'different' };
      assert.equal((await callRoute(requestId, 'POST', prefix, faultRoutes, conflictPayload)).status, 409);
      const foreignReplay = await callRoute(requestId, 'POST', prefix, faultRoutes, payload, 'other');
      assert.equal(foreignReplay.status, 503, 'foreign owner cannot obtain an existing manifest');
      assert.equal(foreignReplay.body.job, undefined);
      assert.equal((await callRoute('', 'GET', statusUrl, faultRoutes)).status, 200);
      assert.equal((await callRoute('', 'GET', statusUrl, faultRoutes, undefined, 'other')).status, 404);
      assert.equal((await callRoute('', 'DELETE', statusUrl, faultRoutes, undefined, 'other')).status, 404);
      assert.equal((await callRoute('', 'GET', statusUrl + '/artifacts/1', faultRoutes)).status, 503);
      const cancel = index ? await callRoute('', 'DELETE', statusUrl, faultRoutes)
        : await callRoute('', 'POST', result.body.job.cancel_url, faultRoutes, {});
      assert.equal(cancel.body.cancel_requested, true);
    }
    assert.equal(cancelled, 3);
    assert.equal(controlManager.running.size + controlManager.queue.length, 0);
    await assert.rejects(faultRoutes.close(), /storage lease cleanup is unconfirmed/);
    await controlStore.close();

    // Another admission can discover a storage fault while this request waits
    // for either pinning or root initialization. Recheck before enqueue and
    // release the source lease acquired by the delayed admission.
    for (const stage of ['pin', 'artifact-open']) {
      let enter, unblock, released = 0, enqueued = 0, openedStore;
      const entered = new Promise(resolve => { enter = resolve; });
      const blocked = new Promise(resolve => { unblock = resolve; });
      const delayedId = crypto.randomUUID();
      const artifactRoot = path.join(temporary, 'late-fault-' + stage);
      const originalStoreOpen = RenderArtifactStore.open;
      if (stage === 'artifact-open') RenderArtifactStore.open = async function(options) {
        const store = await originalStoreOpen.call(this, options);
        if (options.root === artifactRoot) { openedStore = store; enter(); await blocked; }
        return store;
      };
      const racingRoutes = createBlenderRoutes({
        config: { enabled: true, labTrustedPythonOnly: true, dockerExecutable: process.execPath, imageId: 'sha256:' + 'a'.repeat(64), artifactRoot, artifactPrivateRootConfirmed: true },
        jobManager: { ...manager, enqueue(metadata) { enqueued++; return manager.enqueue(metadata); } },
        security: {}, requirePairing: () => owner.origin,
        uploads: { pin: async ({ id }) => {
          if (id === delayedId) {
            if (stage === 'pin') { enter(); await blocked; }
            return { sizeBytes: 1, release: async () => { released++; } };
          }
          return { sizeBytes: 256 * 1024 ** 2 + 1, release: async () => { throw new Error('concurrent lease fault'); } };
        } },
      });
      const admission = callRoute('delayed-admission', 'POST', prefix, racingRoutes, { upload_id: delayedId, input_type: 'python' });
      try {
        await entered;
        const faulty = await callRoute('concurrent-storage-fault', 'POST', prefix, racingRoutes, { upload_id: crypto.randomUUID(), input_type: 'python' });
        assert.equal(faulty.status, 413);
        unblock();
        assert.equal((await admission).status, 503, stage + ': late fault must reject admission');
        assert.equal(enqueued, 0, stage + ': late fault must prevent GPU enqueue');
        assert.equal(released, 1, stage + ': rejected admission must release its pin');
        await assert.rejects(racingRoutes.close(), /storage lease cleanup is unconfirmed/);
      } finally {
        unblock(); await admission;
        RenderArtifactStore.open = originalStoreOpen;
        if (openedStore) await openedStore.close();
      }
    }
    console.log('Shared render storage budget tests passed');
  } finally {
    Date.now = now;
    for (const store of opened) await store.close().catch(() => {});
    await fs.rm(temporary, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

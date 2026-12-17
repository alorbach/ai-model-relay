'use strict';

const assert = require('assert');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Readable } = require('stream');
const { once } = require('events');
const { spawnSync } = require('child_process');
const { RenderArtifactStore } = require('../src/render-artifact-store');

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const bytes = value => Readable.from([Buffer.from(value)]);
const owner = 'authenticated-owner';
const inputs = [{ sizeBytes: 3, sha256: hash('abc') }, { sizeBytes: 2, sha256: hash('de') }];
function request(entry, override = {}) { return { id: entry.id, jobId: entry.jobId, owner, ...override }; }
function rejects(promise, code) { return assert.rejects(promise, error => error.code === code); }
async function collect(stream) { const parts = []; for await (const part of stream) parts.push(part); return Buffer.concat(parts); }

(async () => {
  const temporary = await fsp.mkdtemp(path.join(os.tmpdir(), 'render-artifact-test-'));
  const stores = new Set();
  async function open(name, options = {}) {
    const store = await RenderArtifactStore.open({ root: path.join(temporary, name), privateRootConfirmed: true, ...options });
    stores.add(store);
    return store;
  }
  async function close(store) { await store.close(); stores.delete(store); }
  async function reserve(store, options = {}) {
    return store.reserve({ owner, jobId: crypto.randomUUID(), inputs, maxOutputBytes: 5, ...options });
  }
  async function materialize(store, entry) {
    await store.writeInput(request(entry), 0, bytes('abc'));
    await store.writeInput(request(entry), 1, bytes('de'));
  }
  try {
    const unconfirmedRoot = path.join(temporary, 'unconfirmed');
    await rejects(RenderArtifactStore.open({ root: unconfirmedRoot }), 'INVALID_ARGUMENT');
    await rejects(RenderArtifactStore.open({ root: unconfirmedRoot, privateRootConfirmed: 'true' }), 'INVALID_ARGUMENT');
    await assert.rejects(fsp.access(unconfirmedRoot), error => error.code === 'ENOENT');
    if (process.platform !== 'win32') {
      const publicRoot = path.join(temporary, 'public-root');
      await fsp.mkdir(publicRoot);
      await fsp.chmod(publicRoot, 0o755);
      await rejects(RenderArtifactStore.open({ root: publicRoot, privateRootConfirmed: true }), 'INVALID_ARGUMENT');
      await assert.rejects(fsp.access(path.join(publicRoot, '.owner-lock')), error => error.code === 'ENOENT');
    }
    const store = await open('basic');
    await rejects(RenderArtifactStore.open({ root: store.root, privateRootConfirmed: true }), 'STORE_LOCKED');
    const declaration = { owner, jobId: crypto.randomUUID(), inputs, maxOutputBytes: 5 };
    const [entry, retry] = await Promise.all([store.reserve(declaration), store.reserve(declaration)]);
    assert.equal(entry.id, retry.id);
    assert.equal(entry.reservedBytes, 10, 'Entire materialization plus maximum output is reserved up front');
    await rejects(store.reserve({ ...declaration, maxOutputBytes: 4 }), 'RESERVATION_CONFLICT');
    await rejects(store.reserve({ ...declaration, owner: 'different' }), 'NOT_FOUND');
    await rejects(store.reserve({ ...declaration, jobId: '../escape' }), 'INVALID_ARGUMENT');
    await rejects(store.status(request(entry, { owner: 'different' })), 'NOT_FOUND');
    await rejects(store.status(request(entry, { jobId: crypto.randomUUID() })), 'NOT_FOUND');
    await rejects(store.status(request(entry, { id: '../escape' })), 'NOT_FOUND');
    await rejects(store.openArtifactStream(request(entry)), 'ARTIFACT_UNPUBLISHED');
    await rejects(store.acquireWorker(request(entry)), 'INPUTS_INCOMPLETE');
    await rejects(store.writeInput(request(entry), 2, bytes('x')), 'INVALID_ARGUMENT');
    await rejects(store.writeInput(request(entry), 0, bytes('ab')), 'SIZE_MISMATCH');
    await rejects(store.writeInput(request(entry), 0, bytes('abcd')), 'SIZE_MISMATCH');
    await rejects(store.writeInput(request(entry), 0, bytes('xyz')), 'HASH_MISMATCH');
    const aborted = Readable.from((async function* () { yield Buffer.from('a'); throw Object.assign(new Error('disconnected'), { code: 'ABORTED' }); })());
    await rejects(store.writeInput(request(entry), 0, aborted), 'ABORTED');
    assert(!(await fsp.readdir(path.join(store.root, entry.id))).some(name => name.startsWith('.pending-')));
    await materialize(store, entry);
    await store.writeInput(request(entry), 0, bytes('abc')); // Verified immutable retry.
    const worker = await store.acquireWorker(request(entry));
    assert.deepEqual(JSON.parse(JSON.stringify(worker)), {});
    await rejects(store.acquireWorker(request(entry)), 'WORKSPACE_BUSY');
    await rejects(store.writeInput(request(entry), 0, bytes('abc')), 'WORKSPACE_BUSY');
    await rejects(store.remove(request(entry)), 'WORKSPACE_BUSY');
    await rejects(store.close(), 'WORKSPACE_BUSY');
    await rejects(store.openInputStream(request(entry), {}, 0), 'INVALID_CAPABILITY');
    assert.deepEqual(await collect(await store.openInputStream(request(entry), worker, 0)), Buffer.from('abc'));
    await rejects(store.publishOutput(request(entry), worker, { sizeBytes: 6, stream: bytes('output') }), 'INVALID_ARGUMENT');
    await rejects(store.publishOutput(request(entry), worker, { stream: bytes('123456') }), 'SIZE_MISMATCH');
    await rejects(store.publishOutput(request(entry), worker, { sizeBytes: 3, sha256: hash('xyz'), stream: bytes('out') }), 'HASH_MISMATCH');
    assert.equal((await store.status(request(entry))).published, false);
    // Publication may accept a worker stdout stream with initially unknown size
    // and hash, while the already reserved maximum remains a strict byte bound.
    const published = await store.publishOutput(request(entry), worker, { stream: bytes('out') });
    assert.equal(published.output.sizeBytes, 3);
    assert.equal(published.output.sha256, hash('out'));
    assert(!JSON.stringify(published).includes(store.root));
    await rejects(store.publishOutput(request(entry), worker, { sha256: hash('new'), stream: bytes('new') }), 'OUTPUT_CONFLICT');
    await store.publishOutput(request(entry), worker, { stream: bytes('out') });
    await store.releaseWorker(request(entry), worker);
    await rejects(store.openInputStream(request(entry), worker, 0), 'INVALID_CAPABILITY');
    const reader = await store.openArtifactStream(request(entry));
    await rejects(store.removePublishedJob(owner, entry.jobId), 'WORKSPACE_BUSY');
    await rejects(store.remove(request(entry)), 'WORKSPACE_BUSY');
    await rejects(store.close(), 'WORKSPACE_BUSY');
    assert.deepEqual(await collect(reader), Buffer.from('out'));
    await close(store);
    const recovered = await open('basic');
    assert.equal((await recovered.status(request(entry))).published, true);
    assert.deepEqual(await collect(await recovered.openArtifactStream(request(entry))), Buffer.from('out'));
    assert.equal(recovered.quota(owner).bot.used_bytes, 8);
    await rejects(recovered.removePublishedJob('another-owner', entry.jobId), 'NOT_FOUND');
    assert.equal(await recovered.removePublishedJob(owner, entry.jobId), 8);
    assert.equal(recovered.quota(owner).total.used_count, 0);
    await rejects(recovered.status(request(entry)), 'NOT_FOUND');
    await close(recovered);

    const quotas = await open('quotas', { maxTotalBytes: 20, maxOwnerBytes: 10, maxWorkspaceBytes: 10, maxWorkspaces: 3, maxOwnerWorkspaces: 2 });
    const reserved = await reserve(quotas);
    await rejects(reserve(quotas), 'LIMIT_EXCEEDED');
    await reserve(quotas, { owner: 'second-owner' });
    await rejects(reserve(quotas, { owner: 'third-owner' }), 'LIMIT_EXCEEDED');
    await quotas.remove(request(reserved));
    await reserve(quotas);
    await rejects(reserve(quotas, { maxOutputBytes: 6 }), 'INVALID_ARGUMENT');
    await close(quotas);
    const counts = await open('counts', { maxWorkspaces: 1 });
    await reserve(counts);
    await rejects(reserve(counts, { owner: 'other-owner' }), 'LIMIT_EXCEEDED');
    await close(counts);
    const large = await open('large');
    const largeEntry = await reserve(large, { inputs: [{ sizeBytes: 3 * 1024 ** 3, sha256: hash('declared') }], maxOutputBytes: 2 * 1024 ** 3 });
    assert.equal(largeEntry.reservedBytes, 5 * 1024 ** 3);
    assert((await fsp.stat(path.join(large.root, largeEntry.id, 'meta.json'))).size < 1024);
    await close(large);

    const retention = await open('retention', { workspaceTtlMs: 60000, artifactTtlMs: 60000, maxTotalBytes: 10 });
    const retained = await reserve(retention);
    await materialize(retention, retained);
    const retainedWorker = await retention.acquireWorker(request(retained));
    const realNow = Date.now;
    let simulated = retained.expiresAt + 1;
    Date.now = () => simulated;
    try {
      assert.equal(await retention.cleanup(), 0);
      await rejects(reserve(retention, { owner: 'other' }), 'LIMIT_EXCEEDED');
      assert.deepEqual(await collect(await retention.openInputStream(request(retained), retainedWorker, 1)), Buffer.from('de'));
      const final = await retention.publishOutput(request(retained), retainedWorker, { stream: bytes('out') });
      assert.equal(final.expiresAt, simulated + 60000, 'Artifact gets its retention window at publication');
      await retention.releaseWorker(request(retained), retainedWorker);
      const activeDownload = await retention.openArtifactStream(request(retained));
      simulated = final.expiresAt + 1;
      await rejects(retention.openArtifactStream(request(retained)), 'WORKSPACE_EXPIRED');
      assert.equal(await retention.cleanup(), 0);
      const closed = once(activeDownload, 'close');
      activeDownload.destroy();
      await closed;
      assert.equal(await retention.cleanup(), 1);
    } finally { Date.now = realNow; }
    await close(retention);

    const failure = await open('publication-failure');
    const failedEntry = await reserve(failure);
    await materialize(failure, failedEntry);
    const failedWorker = await failure.acquireWorker(request(failedEntry));
    const rename = fsp.rename;
    fsp.rename = async (from, to) => { if (to.endsWith('published.json')) throw Object.assign(new Error('Commit failed'), { code: 'EIO' }); return rename.call(fsp, from, to); };
    try { await rejects(failure.publishOutput(request(failedEntry), failedWorker, { stream: bytes('out') }), 'EIO'); }
    finally { fsp.rename = rename; }
    await rejects(failure.openArtifactStream(request(failedEntry)), 'ARTIFACT_UNPUBLISHED');
    await failure.publishOutput(request(failedEntry), failedWorker, { stream: bytes('out') });
    fsp.rename = async (from, to) => { if (to.endsWith('worker.json')) throw Object.assign(new Error('Release commit failed'), { code: 'EIO' }); return rename.call(fsp, from, to); };
    try { await rejects(failure.releaseWorker(request(failedEntry), failedWorker), 'EIO'); }
    finally { fsp.rename = rename; }
    assert.equal((await failure.status(request(failedEntry))).workerActive, true);
    await rejects(failure.remove(request(failedEntry)), 'WORKSPACE_BUSY');
    await failure.releaseWorker(request(failedEntry), failedWorker);
    await close(failure);

    const race = await open('publication-race', { workspaceTtlMs: 60000, artifactTtlMs: 120000 });
    const raceEntry = await reserve(race);
    await materialize(race, raceEntry);
    const raceWorker = await race.acquireWorker(request(raceEntry));
    let reached;
    let resume;
    const reachedCommit = new Promise(resolve => { reached = resolve; });
    const mayCommit = new Promise(resolve => { resume = resolve; });
    fsp.rename = async (from, to) => { if (to.endsWith('published.json')) { reached(); await mayCommit; } return rename.call(fsp, from, to); };
    const raceNow = Date.now;
    try {
      const publication = race.publishOutput(request(raceEntry), raceWorker, { stream: bytes('out') });
      await reachedCommit;
      Date.now = () => raceEntry.expiresAt + 1;
      const cleanup = race.cleanup();
      resume();
      const committed = await publication;
      assert.equal(committed.published, true);
      assert.equal(await cleanup, 0);
      await race.releaseWorker(request(raceEntry), raceWorker);
      assert.deepEqual(await collect(await race.openArtifactStream(request(raceEntry))), Buffer.from('out'));
    } finally { fsp.rename = rename; Date.now = raceNow; resume(); }
    await close(race);

    const readerStore = await open('reader-limits', { maxReaders: 3, maxReadersPerWorkspace: 2 });
    async function publishFixture() {
      const value = await reserve(readerStore);
      await materialize(readerStore, value);
      const capability = await readerStore.acquireWorker(request(value));
      await readerStore.publishOutput(request(value), capability, { stream: bytes('out') });
      await readerStore.releaseWorker(request(value), capability);
      return value;
    }
    const readerEntryA = await publishFixture();
    const readerEntryB = await publishFixture();
    const [readA1, readA2] = await Promise.all([readerStore.openArtifactStream(request(readerEntryA)), readerStore.openArtifactStream(request(readerEntryA))]);
    await rejects(readerStore.openArtifactStream(request(readerEntryA)), 'READER_LIMIT_EXCEEDED');
    const readB1 = await readerStore.openArtifactStream(request(readerEntryB));
    await rejects(readerStore.openArtifactStream(request(readerEntryB)), 'READER_LIMIT_EXCEEDED');
    const readA1Closed = once(readA1, 'close');
    readA1.destroy();
    await readA1Closed;
    const readB2 = await readerStore.openArtifactStream(request(readerEntryB));
    const errorClosed = new Promise(resolve => readB2.once('close', resolve));
    const readError = once(readB2, 'error');
    readB2.destroy(Object.assign(new Error('Client download disconnected'), { code: 'CLIENT_ABORT' }));
    assert.equal((await readError)[0].code, 'CLIENT_ABORT');
    await errorClosed;
    const replacement = await readerStore.openArtifactStream(request(readerEntryA));
    assert.deepEqual(await collect(readA2), Buffer.from('out'));
    assert.deepEqual(await collect(replacement), Buffer.from('out'));
    assert.deepEqual(await collect(readB1), Buffer.from('out'));

    // A native open error must free both reservations after the close event.
    const artifactPath = path.join(readerStore.root, readerEntryB.id, 'output.bin');
    const movedPath = path.join(readerStore.root, readerEntryB.id, 'temporarily-moved.bin');
    await fsp.rename(artifactPath, movedPath);
    try {
      const missing = await readerStore.openArtifactStream(request(readerEntryB));
      const missingClosed = new Promise(resolve => missing.once('close', resolve));
      await rejects(collect(missing), 'ENOENT');
      await missingClosed;
    } finally { await fsp.rename(movedPath, artifactPath); }
    const createReadStream = fs.createReadStream;
    fs.createReadStream = () => { throw Object.assign(new Error('Injected stream construction failure'), { code: 'EIO' }); };
    try { await rejects(readerStore.openArtifactStream(request(readerEntryB)), 'EIO'); }
    finally { fs.createReadStream = createReadStream; }
    const [afterErrorA, afterErrorB, afterErrorC] = await Promise.all([
      readerStore.openArtifactStream(request(readerEntryA)),
      readerStore.openArtifactStream(request(readerEntryA)),
      readerStore.openArtifactStream(request(readerEntryB)),
    ]);
    await Promise.all([collect(afterErrorA), collect(afterErrorB), collect(afterErrorC)]);
    await close(readerStore);

    const inputReaders = await open('input-reader-limits', { maxReaders: 1, maxReadersPerWorkspace: 1 });
    const inputReaderEntry = await reserve(inputReaders);
    await materialize(inputReaders, inputReaderEntry);
    const inputWorker = await inputReaders.acquireWorker(request(inputReaderEntry));
    const heldInput = await inputReaders.openInputStream(request(inputReaderEntry), inputWorker, 0);
    await rejects(inputReaders.openInputStream(request(inputReaderEntry), inputWorker, 1), 'READER_LIMIT_EXCEEDED');
    const heldClosed = once(heldInput, 'close');
    heldInput.destroy();
    await heldClosed;
    assert.deepEqual(await collect(await inputReaders.openInputStream(request(inputReaderEntry), inputWorker, 1)), Buffer.from('de'));
    await inputReaders.releaseWorker(request(inputReaderEntry), inputWorker);
    await close(inputReaders);

    const fairReaders = await open('reader-owner-fairness', { maxReaders: 4, maxReadersPerOwner: 2, maxReadersPerWorkspace: 2 });
    async function fairWorkspace(workspaceOwner, publish) {
      const value = await reserve(fairReaders, { owner: workspaceOwner });
      const bound = request(value, { owner: workspaceOwner });
      await fairReaders.writeInput(bound, 0, bytes('abc'));
      await fairReaders.writeInput(bound, 1, bytes('de'));
      const capability = await fairReaders.acquireWorker(bound);
      if (publish) {
        await fairReaders.publishOutput(bound, capability, { stream: bytes('out') });
        await fairReaders.releaseWorker(bound, capability);
      }
      return { bound, capability };
    }
    const fairA1 = await fairWorkspace(owner, true);
    const fairA2 = await fairWorkspace(owner, false);
    const fairB = await fairWorkspace('separate-owner', true);
    const fairDownloadA = await fairReaders.openArtifactStream(fairA1.bound);
    const fairInputA = await fairReaders.openInputStream(fairA2.bound, fairA2.capability, 0);
    // Separate workspaces and both stream types still share one owner's cap.
    await rejects(fairReaders.openInputStream(fairA2.bound, fairA2.capability, 1), 'READER_LIMIT_EXCEEDED');
    const [fairDownloadB1, fairDownloadB2] = await Promise.all([fairReaders.openArtifactStream(fairB.bound), fairReaders.openArtifactStream(fairB.bound)]);
    assert.deepEqual(await collect(fairDownloadB1), Buffer.from('out'));
    assert.deepEqual(await collect(fairDownloadB2), Buffer.from('out'));
    // B has freed global capacity; A must still be limited by its own occupancy.
    await rejects(fairReaders.openArtifactStream(fairA1.bound), 'READER_LIMIT_EXCEEDED');
    const fairInputClosed = new Promise(resolve => fairInputA.once('close', resolve));
    const fairInputError = once(fairInputA, 'error');
    fairInputA.destroy(new Error('Worker pipe closed'));
    await fairInputError;
    await fairInputClosed;
    const fairReplacementA = await fairReaders.openArtifactStream(fairA1.bound);
    await Promise.all([collect(fairDownloadA), collect(fairReplacementA)]);
    const fairFinalA = await fairReaders.openInputStream(fairA2.bound, fairA2.capability, 1);
    assert.deepEqual(await collect(fairFinalA), Buffer.from('de'));
    await fairReaders.releaseWorker(fairA2.bound, fairA2.capability);
    await close(fairReaders);

    // A real process interruption with an active worker must not be interpreted
    // as a safe-to-delete expired workspace, even after the root lock is removed.
    const crashRoot = path.join(temporary, 'crash');
    const child = spawnSync(process.execPath, ['-e', `
      const { RenderArtifactStore } = require(${JSON.stringify(path.resolve(__dirname, '../src/render-artifact-store'))});
      const { Readable } = require('stream'); const crypto = require('crypto');
      (async () => {
        const store = await RenderArtifactStore.open({ root: process.argv[1], privateRootConfirmed: true });
        const jobId = crypto.randomUUID();
        const sha256 = crypto.createHash('sha256').update('abc').digest('hex');
        const entry = await store.reserve({ owner: ${JSON.stringify(owner)}, jobId, inputs: [{ sizeBytes: 3, sha256 }], maxOutputBytes: 5 });
        await store.writeInput({ owner: ${JSON.stringify(owner)}, id: entry.id, jobId }, 0, Readable.from([Buffer.from('abc')]));
        await store.acquireWorker({ owner: ${JSON.stringify(owner)}, id: entry.id, jobId });
        process.stdout.write(JSON.stringify(entry)); process.exit(0);
      })().catch(e => { console.error(e); process.exit(1); });
    `, crashRoot], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    const interrupted = JSON.parse(child.stdout);
    await rejects(RenderArtifactStore.open({ root: crashRoot, privateRootConfirmed: true }), 'STORE_LOCKED');
    await fsp.unlink(path.join(crashRoot, '.owner-lock')); // Proven fixture process exit.
    await rejects(RenderArtifactStore.open({ root: crashRoot, privateRootConfirmed: true }), 'STALE_WORKSPACE');
    // This fixture never spawned external workers, so its exit proves exclusivity.
    await fsp.unlink(path.join(crashRoot, interrupted.id, 'worker.json'));
    await fsp.writeFile(path.join(crashRoot, interrupted.id, `.pending-${crypto.randomUUID()}`), 'interrupted stream');
    const crashRecovered = await open('crash');
    assert.equal((await crashRecovered.status(request(interrupted))).inputs[0].ready, true);
    assert(!(await fsp.readdir(path.join(crashRoot, interrupted.id))).some(name => name.startsWith('.pending-')));
    const recoveredWorker = await crashRecovered.acquireWorker(request(interrupted));
    await crashRecovered.publishOutput(request(interrupted), recoveredWorker, { stream: bytes('out') });
    await crashRecovered.releaseWorker(request(interrupted), recoveredWorker);
    await close(crashRecovered);
    await fsp.rename(path.join(crashRoot, interrupted.id), path.join(crashRoot, `.deleted-${interrupted.id}`));
    const deleted = await open('crash');
    await rejects(deleted.status(request(interrupted)), 'NOT_FOUND');
    assert.deepEqual(await fsp.readdir(crashRoot), ['.owner-lock']);
    await close(deleted);

    const corrupt = await open('corrupt');
    const corruptEntry = await reserve(corrupt);
    await materialize(corrupt, corruptEntry);
    await close(corrupt);
    const corruptFile = await fsp.open(path.join(corrupt.root, corruptEntry.id, 'input-000.bin'), 'r+');
    await corruptFile.write(Buffer.from('X'), 0, 1, 80);
    await corruptFile.close();
    await rejects(RenderArtifactStore.open({ root: corrupt.root, privateRootConfirmed: true }), 'CORRUPT_STORE');
    console.log('render artifact store tests passed');
  } finally {
    for (const store of stores) await store.close().catch(() => {});
    await fsp.rm(temporary, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

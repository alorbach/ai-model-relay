'use strict';

const assert = require('assert');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { once } = require('events');
const { spawnSync } = require('child_process');
const { RenderUploadStore, MAX_CHUNK_BYTES } = require('../src/render-upload-store');

const owner = { principal: 'authenticated-user-1', origin: 'https://render.example' };
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const source = bytes => Readable.from([bytes]);
const request = entry => ({ ...owner, id: entry.id });
async function rejects(promise, code) { await assert.rejects(promise, error => error.code === code); }
async function create(store, bytes, chunkBytes = 3, extra = {}) {
  return store.create({ ...owner, totalBytes: bytes.length, chunkBytes, sha256: hash(bytes), ...extra });
}
async function put(store, entry, index, bytes, extra = {}) {
  return store.putChunk({ ...request(entry), index, size: bytes.length, sha256: hash(bytes), stream: source(bytes), ...extra });
}
async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

(async () => {
  const temporary = await fsp.mkdtemp(path.join(os.tmpdir(), 'render-upload-test-'));
  const stores = new Set();
  async function open(name, options = {}) {
    const store = await RenderUploadStore.open({ root: path.join(temporary, name), ...options });
    stores.add(store);
    return store;
  }
  async function close(store) { await store.close(); stores.delete(store); }
  try {
    const store = await open('basic');
    assert.equal(store.limits.maxUploads, 512);
    assert.equal(store.limits.maxPrincipalUploads, 128);
    await rejects(RenderUploadStore.open({ root: store.root }), 'STORE_LOCKED');
    const bytes = Buffer.from('abcdefg');
    const entry = await create(store, bytes);
    await rejects(store.status({ ...request(entry), principal: 'someone-else' }), 'NOT_FOUND');
    await rejects(store.status({ ...request(entry), origin: 'https://other.example' }), 'NOT_FOUND');
    await rejects(store.status({ ...owner, id: '../escape' }), 'NOT_FOUND');
    await rejects(store.create({ ...owner, origin: 'https://render.example/path', totalBytes: 1, sha256: hash('x') }), 'INVALID_ARGUMENT');
    await rejects(create(store, bytes, MAX_CHUNK_BYTES + 1), 'INVALID_ARGUMENT');
    await rejects(put(store, entry, 1, bytes.subarray(3, 6)), 'CHUNK_ORDER');
    await rejects(store.finalize(request(entry)), 'UPLOAD_INCOMPLETE');
    await rejects(store.openReadStream(request(entry)), 'UPLOAD_INCOMPLETE');
    const first = bytes.subarray(0, 3);
    // The global queue serializes simultaneous writes and turns the second into
    // a verified retry rather than truncating or appending duplicate bytes.
    const results = await Promise.all([put(store, entry, 0, first), put(store, entry, 0, first)]);
    assert(results.every(result => result.nextChunk === 1));
    await rejects(put(store, entry, 0, Buffer.from('xyz')), 'CHUNK_CONFLICT');
    await rejects(put(store, entry, 0, Buffer.from('xyz'), { sha256: hash(first) }), 'CHUNK_HASH');
    await rejects(put(store, entry, 1, first, { stream: source(Buffer.from('ab')) }), 'CHUNK_SIZE');
    await rejects(put(store, entry, 1, first, { stream: source(Buffer.from('abcd')) }), 'CHUNK_SIZE');
    await rejects(put(store, entry, 1, first, { sha256: hash('xyz') }), 'CHUNK_HASH');
    const failing = Readable.from((async function* () { yield Buffer.from('a'); throw Object.assign(new Error('transport disconnected'), { code: 'TRANSPORT' }); })());
    await rejects(put(store, entry, 1, first, { stream: failing }), 'TRANSPORT');
    assert.equal((await store.status(request(entry))).nextChunk, 1);
    assert(!(await fsp.readdir(path.join(store.root, entry.id))).some(name => name.startsWith('.pending-')));
    await put(store, entry, 1, bytes.subarray(3, 6));
    await put(store, entry, 2, bytes.subarray(6));
    assert.equal((await store.finalize(request(entry))).complete, true);
    assert.equal((await store.finalize(request(entry))).complete, true);
    assert.deepEqual(await collect(await store.openReadStream(request(entry))), bytes);
    const reader = await store.openReadStream(request(entry));
    await rejects(store.remove(request(entry)), 'UPLOAD_BUSY');
    await rejects(store.close(), 'UPLOAD_BUSY');
    const closed = once(reader, 'close');
    reader.destroy();
    await closed;
    await close(store);
    const recovered = await open('basic');
    assert.equal((await recovered.status(request(entry))).complete, true);
    assert.deepEqual(await collect(await recovered.openReadStream(request(entry))), bytes);
    await recovered.remove(request(entry));
    await rejects(recovered.status(request(entry)), 'NOT_FOUND');
    await close(recovered);

    const limits = await open('limits', { maxTotalBytes: 10, maxFileBytes: 10, maxPrincipalBytes: 6, maxPrincipalUploads: 1, maxUploads: 2, maxChunks: 3 });
    await rejects(create(limits, Buffer.alloc(11)), 'INVALID_ARGUMENT');
    await rejects(create(limits, Buffer.alloc(4), 1), 'LIMIT_EXCEEDED');
    const limited = await create(limits, Buffer.alloc(6), 3);
    await rejects(create(limits, Buffer.alloc(1)), 'LIMIT_EXCEEDED');
    await create(limits, Buffer.alloc(4), 3, { principal: 'user-2' });
    await rejects(create(limits, Buffer.alloc(1), 3, { principal: 'user-3' }), 'LIMIT_EXCEEDED');
    await limits.remove(request(limited));
    await create(limits, Buffer.alloc(2));
    await close(limits);

    const defaultCounts = await open('default-counts');
    for (let i = 0; i < 128; i++) await create(defaultCounts, Buffer.from('x'));
    await rejects(create(defaultCounts, Buffer.from('x')), 'LIMIT_EXCEEDED');
    await create(defaultCounts, Buffer.from('x'), 3, { principal: 'user-2' });
    await close(defaultCounts);

    const large = await open('large');
    const multiGb = await large.create({ ...owner, totalBytes: 3 * 1024 ** 3, sha256: hash('not-uploaded') });
    assert.equal(multiGb.chunkBytes, MAX_CHUNK_BYTES);
    assert.equal((await fsp.stat(path.join(large.root, multiGb.id, 'meta.json'))).size < 1024, true);
    await close(large);

    const wrongHash = await open('whole-hash');
    const bad = await create(wrongHash, Buffer.from('abc'), 3, { sha256: hash('xyz') });
    await put(wrongHash, bad, 0, Buffer.from('abc'));
    await rejects(wrongHash.finalize(request(bad)), 'UPLOAD_HASH');
    await close(wrongHash);

    // A real child process exits without close, leaving a committed chunk and an
    // incomplete temporary file. Reopening fails closed until an operator has
    // established exclusivity (here proven by the child's completed exit).
    const crashRoot = path.join(temporary, 'crash');
    const child = spawnSync(process.execPath, ['-e', `
      const { RenderUploadStore } = require(${JSON.stringify(path.resolve(__dirname, '../src/render-upload-store'))});
      const fs = require('fs'); const { Readable } = require('stream');
      const crypto = require('crypto'); const path = require('path');
      const hash = b => crypto.createHash('sha256').update(b).digest('hex');
      (async () => {
        const store = await RenderUploadStore.open({ root: process.argv[1] });
        const owner = ${JSON.stringify(owner)};
        const entry = await store.create({ ...owner, totalBytes: 6, chunkBytes: 3, sha256: hash('abcdef') });
        await store.putChunk({ ...owner, id: entry.id, index: 0, size: 3, sha256: hash('abc'), stream: Readable.from([Buffer.from('abc')]) });
        fs.writeFileSync(path.join(store.root, entry.id, '.pending-' + crypto.randomUUID()), 'interrupted');
        process.stdout.write(entry.id); process.exit(0);
      })().catch(e => { console.error(e); process.exit(1); });
    `, crashRoot], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    const crashId = child.stdout;
    await rejects(RenderUploadStore.open({ root: crashRoot }), 'STORE_LOCKED');
    await fsp.unlink(path.join(crashRoot, '.owner-lock'));
    const crash = await open('crash');
    assert.equal((await crash.status({ ...owner, id: crashId })).nextChunk, 1);
    assert(!(await fsp.readdir(path.join(crashRoot, crashId))).some(name => name.startsWith('.pending-')));
    await put(crash, { id: crashId }, 0, Buffer.from('abc'));
    await put(crash, { id: crashId }, 1, Buffer.from('def'));
    await crash.finalize({ ...owner, id: crashId });
    await close(crash);

    // A delete commits by renaming the directory; restart finishes deletion.
    await fsp.rename(path.join(crashRoot, crashId), path.join(crashRoot, `.deleted-${crashId}`));
    const deleted = await open('crash');
    await rejects(deleted.status({ ...owner, id: crashId }), 'NOT_FOUND');
    assert.deepEqual((await fsp.readdir(crashRoot)).sort(), ['.lease-key', '.owner-lock']);
    await close(deleted);

    const corrupt = await open('corrupt');
    const corruptEntry = await create(corrupt, Buffer.from('abc'));
    await put(corrupt, corruptEntry, 0, Buffer.from('abc'));
    await close(corrupt);
    const handle = await fsp.open(path.join(corrupt.root, corruptEntry.id, '00000000.chunk'), 'r+');
    await handle.write(Buffer.from('X'), 0, 1, 80);
    await handle.close();
    await rejects(RenderUploadStore.open({ root: corrupt.root }), 'CORRUPT_STORE');

    const expiry = await open('expiry', { ttlMs: 60000 });
    const expired = await create(expiry, Buffer.from('abc'));
    await put(expiry, expired, 0, Buffer.from('abc'));
    await expiry.finalize(request(expired));
    const liveReader = await expiry.openReadStream(request(expired));
    const realNow = Date.now;
    const advancedTime = realNow() + 60001;
    Date.now = () => advancedTime;
    try {
      await rejects(expiry.status(request(expired)), 'UPLOAD_EXPIRED');
      assert.equal(await expiry.cleanup(), 0);
      const readerClosed = once(liveReader, 'close');
      liveReader.destroy();
      await readerClosed;
      assert.equal(await expiry.cleanup(), 1);
    } finally { Date.now = realNow; }
    await close(expiry);

    const leased = await open('leases', { ttlMs: 60000, maxLeasesPerUpload: 2, maxLeasesPerPrincipal: 2, maxLeases: 2, maxUploads: 2 });
    const retained = await create(leased, Buffer.from('abc'));
    const capability = await leased.createJobCapability();
    const credentials = leased.exportJobCapability(capability);
    assert(/^[0-9a-f-]{36}$/.test(capability.jobId));
    assert(!JSON.stringify(capability).includes(credentials.secret));
    await rejects(leased.pin(request(retained), capability), 'UPLOAD_INCOMPLETE');
    await put(leased, retained, 0, Buffer.from('abc'));
    await leased.finalize(request(retained));
    await rejects(leased.pin({ ...request(retained), principal: 'not-owner' }, capability), 'NOT_FOUND');
    await rejects(leased.pin(request(retained), { jobId: capability.jobId }), 'INVALID_CAPABILITY');
    assert.deepEqual(await leased.pin(request(retained), capability), await leased.pin(request(retained), capability));
    const secondCapability = await leased.createJobCapability();
    await leased.pin(request(retained), secondCapability);
    const thirdCapability = await leased.createJobCapability();
    await rejects(leased.pin(request(retained), thirdCapability), 'LIMIT_EXCEEDED');
    await rejects(leased.remove(request(retained)), 'UPLOAD_PINNED');
    const persisted = await fsp.readFile(path.join(leased.root, retained.id, 'leases.json'), 'utf8');
    assert(!persisted.includes(credentials.secret));
    assert(persisted.includes(capability.jobId));
    const beforeAdvance = Date.now;
    const pastExpiry = retained.expiresAt + 1;
    Date.now = () => pastExpiry;
    try {
      assert.equal(await leased.cleanup(), 0);
      assert.equal((await leased.pin(request(retained), capability)).pinned, true, 'Retry after TTL must retain the original pin');
      await rejects(leased.pin(request(retained), thirdCapability), 'UPLOAD_EXPIRED');
      await rejects(leased.openReadStream(request(retained)), 'UPLOAD_EXPIRED');
      await rejects(leased.openLeaseReadStream({ ...request(retained), origin: 'https://wrong.example' }, capability), 'NOT_FOUND');
      await rejects(leased.openLeaseReadStream(request(retained), thirdCapability), 'INVALID_CAPABILITY');
      assert.deepEqual(await collect(await leased.openLeaseReadStream(request(retained), capability)), Buffer.from('abc'));
      await rejects(leased.releaseLease({ id: retained.id }, { jobId: capability.jobId }), 'INVALID_CAPABILITY');
      await leased.releaseLease({ id: retained.id }, capability);
      assert.equal(await leased.cleanup(), 0, 'Releasing one job must preserve the other job pin');
      const lastReader = await leased.openLeaseReadStream(request(retained), secondCapability);
      await leased.releaseLease({ id: retained.id }, secondCapability);
      assert.equal(await leased.cleanup(), 0, 'An already opened lease reader remains protected after release');
      const lastClosed = once(lastReader, 'close');
      lastReader.destroy();
      await lastClosed;
      assert.equal(await leased.cleanup(), 1);
    } finally { Date.now = beforeAdvance; }
    await close(leased);

    const leaseQuotas = await open('lease-quotas', { maxLeasesPerUpload: 2, maxLeasesPerPrincipal: 1, maxLeases: 2 });
    async function finalizedFor(principal) {
      const value = await create(leaseQuotas, Buffer.from('abc'), 3, { principal });
      const bound = { ...request(value), principal };
      await put(leaseQuotas, value, 0, Buffer.from('abc'), { principal });
      await leaseQuotas.finalize(bound);
      return bound;
    }
    const quotaFirst = await finalizedFor(owner.principal);
    const quotaSecond = await finalizedFor(owner.principal);
    const quotaThird = await finalizedFor('other-owner');
    const quotaFourth = await finalizedFor('third-owner');
    const quotaCap = await leaseQuotas.createJobCapability();
    await leaseQuotas.pin(quotaFirst, quotaCap);
    await rejects(leaseQuotas.pin(quotaSecond, quotaCap), 'LIMIT_EXCEEDED');
    await leaseQuotas.pin(quotaThird, quotaCap);
    await rejects(leaseQuotas.pin(quotaFourth, quotaCap), 'LIMIT_EXCEEDED');
    await close(leaseQuotas);
    await fsp.unlink(path.join(leaseQuotas.root, '.lease-key'));
    await rejects(RenderUploadStore.open({ root: leaseQuotas.root }), 'CORRUPT_STORE');

    // Pin commits and cleanup share the mutation queue. Pause the atomic rename
    // while the original TTL elapses; queued cleanup must observe the pin commit.
    const raceStore = await open('lease-race', { ttlMs: 60000 });
    const raceEntry = await create(raceStore, Buffer.from('abc'));
    await put(raceStore, raceEntry, 0, Buffer.from('abc'));
    await raceStore.finalize(request(raceEntry));
    const raceCapability = await raceStore.createJobCapability();
    const notYetPinned = raceStore.exportJobCapability(await raceStore.createJobCapability());
    const rename = fsp.rename;
    let reached;
    let resume;
    const reachedRename = new Promise(resolve => { reached = resolve; });
    const mayRename = new Promise(resolve => { resume = resolve; });
    fsp.rename = async (from, to) => {
      if (to === path.join(raceStore.root, raceEntry.id, 'leases.json')) { reached(); await mayRename; }
      return rename.call(fsp, from, to);
    };
    const raceNow = Date.now;
    try {
      const pinning = raceStore.pin(request(raceEntry), raceCapability);
      await reachedRename;
      Date.now = () => raceEntry.expiresAt + 1;
      const cleaning = raceStore.cleanup();
      resume();
      await pinning;
      assert.equal(await cleaning, 0);
    } finally { fsp.rename = rename; Date.now = raceNow; resume(); }
    await close(raceStore);
    const raceRecovered = await open('lease-race');
    const raceCredentials = raceStore.exportJobCapability(raceCapability);
    const restoredRace = await raceRecovered.restoreJobCapability(raceCredentials);
    const restoredPending = await raceRecovered.restoreJobCapability(notYetPinned);
    await raceRecovered.pin(request(raceEntry), restoredPending);
    assert.equal((await raceRecovered.pin(request(raceEntry), restoredRace)).pinned, true);
    await raceRecovered.releaseLease({ id: raceEntry.id }, restoredRace);
    await raceRecovered.releaseLease({ id: raceEntry.id }, restoredPending);
    await close(raceRecovered);

    // Real process interruption after the durable pin commit, without close or
    // an acknowledged RPC result. Credentials represent a private job journal.
    const leaseCrashRoot = path.join(temporary, 'lease-crash');
    const pinChild = spawnSync(process.execPath, ['-e', `
      const { RenderUploadStore } = require(${JSON.stringify(path.resolve(__dirname, '../src/render-upload-store'))});
      const { Readable } = require('stream'); const crypto = require('crypto');
      const hash = b => crypto.createHash('sha256').update(b).digest('hex');
      (async () => {
        const store = await RenderUploadStore.open({ root: process.argv[1], ttlMs: 60000 });
        const owner = ${JSON.stringify(owner)};
        const entry = await store.create({ ...owner, totalBytes: 3, chunkBytes: 3, sha256: hash('abc') });
        await store.putChunk({ ...owner, id: entry.id, index: 0, size: 3, sha256: hash('abc'), stream: Readable.from([Buffer.from('abc')]) });
        await store.finalize({ ...owner, id: entry.id });
        const cap = await store.createJobCapability();
        await store.pin({ ...owner, id: entry.id }, cap);
        process.stdout.write(JSON.stringify({ entry, credentials: store.exportJobCapability(cap) }));
        process.exit(0);
      })().catch(e => { console.error(e); process.exit(1); });
    `, leaseCrashRoot], { encoding: 'utf8' });
    assert.equal(pinChild.status, 0, pinChild.stderr);
    const committedPin = JSON.parse(pinChild.stdout);
    await rejects(RenderUploadStore.open({ root: leaseCrashRoot }), 'STORE_LOCKED');
    // The child has exited; this is explicit operator recovery, never lock stealing.
    await fsp.unlink(path.join(leaseCrashRoot, '.owner-lock'));
    const recoveryNow = Date.now;
    Date.now = () => committedPin.entry.expiresAt + 1;
    let durable;
    try { durable = await open('lease-crash'); }
    finally { Date.now = recoveryNow; }
    await rejects(durable.restoreJobCapability({ ...committedPin.credentials, secret: crypto.randomBytes(32).toString('base64url') }), 'INVALID_CAPABILITY');
    const durableCap = await durable.restoreJobCapability(committedPin.credentials);
    const durableRename = fsp.rename;
    fsp.rename = async (from, to) => {
      if (to === path.join(durable.root, committedPin.entry.id, 'leases.json')) throw Object.assign(new Error('Injected commit failure'), { code: 'EIO' });
      return durableRename.call(fsp, from, to);
    };
    try { await rejects(durable.releaseLease({ id: committedPin.entry.id }, durableCap), 'EIO'); }
    finally { fsp.rename = durableRename; }
    assert.equal((await durable.pin(request(committedPin.entry), durableCap)).pinned, true, 'Failed release must preserve the existing pin');
    const durableNow = Date.now;
    Date.now = () => committedPin.entry.expiresAt + 1;
    try {
      assert.equal(await durable.cleanup(), 0);
      assert.equal((await durable.pin(request(committedPin.entry), durableCap)).pinned, true);
      assert.deepEqual(await collect(await durable.openLeaseReadStream(request(committedPin.entry), durableCap)), Buffer.from('abc'));
      await durable.releaseLease({ id: committedPin.entry.id }, durableCap);
      await durable.releaseLease({ id: committedPin.entry.id }, durableCap);
    } finally { Date.now = durableNow; }
    await close(durable);
    const releasedRecovery = await open('lease-crash');
    const releasedCapability = await releasedRecovery.restoreJobCapability(committedPin.credentials);
    await rejects(releasedRecovery.openLeaseReadStream(request(committedPin.entry), releasedCapability), 'INVALID_CAPABILITY');
    const releasedNow = Date.now;
    Date.now = () => committedPin.entry.expiresAt + 1;
    try { assert.equal(await releasedRecovery.cleanup(), 1); }
    finally { Date.now = releasedNow; }
    await close(releasedRecovery);

    console.log('render-upload-store tests passed');
  } finally {
    for (const store of stores) await store.close().catch(() => {});
    await fsp.rm(temporary, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

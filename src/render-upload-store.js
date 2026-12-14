'use strict';

// Private local storage primitive, deliberately not an HTTP route. The caller must
// supply authenticated principal/origin values, a private administrator-selected
// root, and streams with transport timeouts. No client paths or URLs are fetched.
// One owner per root: an exclusive persistent lock fails closed after a crash.
// To recover a crashed owner, an operator must FIRST ensure no owner is running,
// then remove .owner-lock. Never steal this lock based on timestamps or PIDs.
// Recovery checks every committed byte. fsync + rename protects against process
// interruption; portable Node filesystem APIs do not promise power-loss durability
// on every OS/filesystem. Root and its ancestors must not be writable by clients.
// Byte budgets reserve payload bytes; disk usage also includes an 80-byte header
// per chunk, bounded metadata, and filesystem allocation overhead.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');

const MAX_CHUNK_BYTES = 32 * 1024 * 1024;
const HEADER_BYTES = 80;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const CHUNK = /^(\d{8})\.chunk$/;
const CAPABILITIES = new WeakMap();

function capabilityData(store, capability) {
  const data = capability && CAPABILITIES.get(capability);
  if (!data || data.store !== store) fail('INVALID_CAPABILITY', 'Invalid server job capability');
  return data;
}
function mintCapability(store, jobId, secret) {
  const capability = Object.freeze({ jobId });
  CAPABILITIES.set(capability, { store, jobId, secret, hash: digest(secret) });
  return capability;
}
function jobSecret(store, jobId) {
  return crypto.createHmac('sha256', store.capabilityKey).update(`render-upload-job-v1:${jobId}`).digest('base64url');
}

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}
function integer(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail('INVALID_ARGUMENT', `Invalid ${label}`);
  return value;
}
function digest(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function binding(principal, origin) {
  if (typeof principal !== 'string' || !principal || principal.length > 512) fail('INVALID_ARGUMENT', 'Invalid principal');
  let parsed;
  try { parsed = new URL(origin); } catch { fail('INVALID_ARGUMENT', 'Invalid origin'); }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.origin !== origin) fail('INVALID_ARGUMENT', 'Origin must be canonical');
  return { principalHash: digest(principal), originHash: digest(origin) };
}
function chunkName(index) { return `${String(index).padStart(8, '0')}.chunk`; }
async function regularFile(filename) {
  const stat = await fsp.lstat(filename);
  if (!stat.isFile() || stat.isSymbolicLink()) fail('CORRUPT_STORE', 'Unexpected storage entry');
  return stat;
}
async function atomicWrite(directory, name, bytes) {
  const temporary = path.join(directory, `.pending-${crypto.randomUUID()}`);
  let handle;
  try {
    handle = await fsp.open(temporary, 'wx', 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    await fsp.rename(temporary, path.join(directory, name));
  } finally {
    if (handle) await handle.close();
    await fsp.rm(temporary, { force: true });
  }
}
async function inspectChunk(filename, expectedSize, wholeHash) {
  const stat = await regularFile(filename);
  if (stat.size !== expectedSize + HEADER_BYTES) fail('CORRUPT_STORE', 'Chunk size mismatch');
  const handle = await fsp.open(filename, 'r');
  let header;
  try {
    header = Buffer.alloc(HEADER_BYTES);
    const result = await handle.read(header, 0, HEADER_BYTES, 0);
    if (result.bytesRead !== HEADER_BYTES) fail('CORRUPT_STORE', 'Truncated chunk');
  } finally { await handle.close(); }
  const hash = header.subarray(0, 64).toString('ascii');
  if (!HASH.test(hash) || header.subarray(64).toString('ascii') !== String(expectedSize).padStart(16, '0')) fail('CORRUPT_STORE', 'Invalid chunk header');
  const actual = crypto.createHash('sha256');
  for await (const bytes of fs.createReadStream(filename, { start: HEADER_BYTES })) {
    actual.update(bytes);
    if (wholeHash) wholeHash.update(bytes);
  }
  if (actual.digest('hex') !== hash) fail('CORRUPT_STORE', 'Chunk hash mismatch');
  return hash;
}

class RenderUploadStore {
  static async open(options) {
    const store = new RenderUploadStore(options);
    await store._initialize();
    return store;
  }

  constructor(options = {}) {
    if (typeof options.root !== 'string' || !path.isAbsolute(options.root)) fail('INVALID_ARGUMENT', 'An absolute private storage root is required');
    this.root = path.resolve(options.root);
    this.storageBudget = options.storageBudget;
    this.budgetScope = `uploads:${this.root}`;
    this.getTtlMs = options.getTtlMs || (() => this.limits.ttlMs);
    this.limits = {
      maxFileBytes: options.maxFileBytes ?? 32 * 1024 ** 3,
      maxTotalBytes: options.maxTotalBytes ?? 64 * 1024 ** 3,
      maxPrincipalBytes: options.maxPrincipalBytes ?? 32 * 1024 ** 3,
      maxUploads: options.maxUploads ?? 512,
      maxPrincipalUploads: options.maxPrincipalUploads ?? 128,
      maxChunks: options.maxChunks ?? 65536,
      ttlMs: options.ttlMs ?? 24 * 60 * 60 * 1000,
      maxLeasesPerUpload: options.maxLeasesPerUpload ?? 4,
      maxLeasesPerPrincipal: options.maxLeasesPerPrincipal ?? 16,
      maxLeases: options.maxLeases ?? 64,
    };
    for (const [key, value] of Object.entries(this.limits)) integer(value, 1, Number.MAX_SAFE_INTEGER, key);
    integer(this.limits.maxChunks, 1, 99999999, 'maxChunks');
    integer(this.limits.maxLeasesPerUpload, 1, 128, 'maxLeasesPerUpload');
    integer(this.limits.maxLeasesPerPrincipal, 1, 4096, 'maxLeasesPerPrincipal');
    integer(this.limits.maxLeases, 1, 4096, 'maxLeases');
    this.entries = new Map();
    this.queue = Promise.resolve();
    this.pending = 0;
    this.closed = true;
    this.lock = null;
  }

  async _initialize() {
    await fsp.mkdir(this.root, { recursive: true, mode: 0o700 });
    const stat = await fsp.lstat(this.root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('INVALID_ARGUMENT', 'Storage root must be a private directory');
    try { this.lock = await fsp.open(path.join(this.root, '.owner-lock'), 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') fail('STORE_LOCKED', 'Storage already owned or requires operator crash recovery');
      throw error;
    }
    try {
      await this.lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      await this.lock.sync();
      for (const name of await fsp.readdir(this.root)) {
        if (name === '.owner-lock') continue;
        if (name === '.lease-key') continue;
        if (/^\.pending-[0-9a-f-]{36}$/.test(name)) {
          await regularFile(path.join(this.root, name));
          await fsp.unlink(path.join(this.root, name));
          continue;
        }
        if (name.startsWith('.deleted-') && ID.test(name.slice(9))) {
          const tombstone = path.join(this.root, name);
          const tombstoneStat = await fsp.lstat(tombstone);
          if (!tombstoneStat.isDirectory() || tombstoneStat.isSymbolicLink()) fail('CORRUPT_STORE', 'Invalid deletion entry');
          await fsp.rm(tombstone, { recursive: true, force: true });
          continue;
        }
        if (!ID.test(name)) fail('CORRUPT_STORE', 'Unexpected storage directory');
        await this._recover(name);
      }
      this._checkBudget();
      this._checkLeaseBudget();
      const keyPath = path.join(this.root, '.lease-key');
      try {
        if ((await regularFile(keyPath)).size !== 32) fail('CORRUPT_STORE', 'Invalid capability key');
        this.capabilityKey = await fsp.readFile(keyPath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if ([...this.entries.values()].some(entry => entry.leases.size)) fail('CORRUPT_STORE', 'Missing capability key');
        this.capabilityKey = crypto.randomBytes(32);
        await atomicWrite(this.root, '.lease-key', this.capabilityKey);
      }
      for (const entry of this.entries.values()) {
        for (const pin of entry.leases.values()) {
          if (pin.capabilityHash !== digest(jobSecret(this, pin.jobId))) fail('CORRUPT_STORE', 'Invalid job lease identity');
        }
      }
      this.storageBudget?.recover(this.budgetScope, [...this.entries.values()].map(entry => [entry.id, entry.totalBytes]), () => this.cleanup());
      this.closed = false;
    } catch (error) {
      await this.lock.close();
      this.lock = null;
      await fsp.unlink(path.join(this.root, '.owner-lock'));
      throw error;
    }
  }

  async _recover(id) {
    const directory = path.join(this.root, id);
    const stat = await fsp.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('CORRUPT_STORE', 'Invalid upload directory');
    let files = await fsp.readdir(directory);
    for (const name of files) {
      if (/^\.pending-[0-9a-f-]{36}$/.test(name)) {
        await regularFile(path.join(directory, name));
        await fsp.unlink(path.join(directory, name));
      } else if (!['meta.json', 'complete.json', 'leases.json'].includes(name) && !CHUNK.test(name)) fail('CORRUPT_STORE', 'Unexpected upload entry');
    }
    files = await fsp.readdir(directory);
    if (!files.includes('meta.json')) {
      if (files.length) fail('CORRUPT_STORE', 'Missing upload metadata');
      await fsp.rmdir(directory);
      return;
    }
    const metadataPath = path.join(directory, 'meta.json');
    if ((await regularFile(metadataPath)).size > 4096) fail('CORRUPT_STORE', 'Oversized metadata');
    let meta;
    try { meta = JSON.parse(await fsp.readFile(metadataPath, 'utf8')); }
    catch { fail('CORRUPT_STORE', 'Invalid metadata'); }
    if (!meta || meta.version !== 1 || meta.id !== id ||
        !['sha256', 'principalHash', 'originHash'].every(key => typeof meta[key] === 'string' && HASH.test(meta[key]))) fail('CORRUPT_STORE', 'Invalid metadata');
    integer(meta.totalBytes, 1, this.limits.maxFileBytes, 'stored totalBytes');
    integer(meta.chunkBytes, 1, MAX_CHUNK_BYTES, 'stored chunkBytes');
    integer(meta.createdAt, 1, Number.MAX_SAFE_INTEGER, 'stored createdAt');
    integer(meta.expiresAt, meta.createdAt, Number.MAX_SAFE_INTEGER, 'stored expiresAt');
    if (Math.ceil(meta.totalBytes / meta.chunkBytes) > this.limits.maxChunks) fail('LIMIT_EXCEEDED', 'Too many stored chunks');
    const names = files.filter(name => CHUNK.test(name)).sort();
    if (names.length > Math.ceil(meta.totalBytes / meta.chunkBytes)) fail('CORRUPT_STORE', 'Too many chunks');
    const hashes = [];
    const whole = crypto.createHash('sha256');
    for (let index = 0; index < names.length; index++) {
      if (names[index] !== chunkName(index)) fail('CORRUPT_STORE', 'Nonconsecutive chunks');
      hashes.push(await inspectChunk(path.join(directory, names[index]), Math.min(meta.chunkBytes, meta.totalBytes - index * meta.chunkBytes), whole));
    }
    let complete = false;
    if (files.includes('complete.json')) {
      const markerPath = path.join(directory, 'complete.json');
      if ((await regularFile(markerPath)).size > 256) fail('CORRUPT_STORE', 'Invalid completion marker');
      const expectedMarker = JSON.stringify({ sha256: meta.sha256, totalBytes: meta.totalBytes });
      if (await fsp.readFile(markerPath, 'utf8') !== expectedMarker || names.length !== Math.ceil(meta.totalBytes / meta.chunkBytes) || whole.digest('hex') !== meta.sha256) fail('CORRUPT_STORE', 'Invalid completed upload');
      complete = true;
    }
    const leases = new Map();
    if (files.includes('leases.json')) {
      const leasePath = path.join(directory, 'leases.json');
      if (!complete || (await regularFile(leasePath)).size > 65536) fail('CORRUPT_STORE', 'Invalid lease metadata');
      let record;
      try { record = JSON.parse(await fsp.readFile(leasePath, 'utf8')); }
      catch { fail('CORRUPT_STORE', 'Invalid lease metadata'); }
      if (!record || record.version !== 1 || !Array.isArray(record.pins) || record.pins.length > this.limits.maxLeasesPerUpload) fail('CORRUPT_STORE', 'Invalid lease metadata');
      for (const pin of record.pins) {
        if (!pin || typeof pin.jobId !== 'string' || !ID.test(pin.jobId) || typeof pin.capabilityHash !== 'string' || !HASH.test(pin.capabilityHash) || leases.has(pin.jobId) ||
            !Number.isSafeInteger(pin.createdAt) || pin.createdAt < meta.createdAt || pin.createdAt >= meta.expiresAt) fail('CORRUPT_STORE', 'Invalid lease metadata');
        leases.set(pin.jobId, pin);
      }
    }
    this.entries.set(id, { ...meta, hashes, complete, readers: 0, leases });
  }

  _run(task) {
    // Bound promises waiting for the single mutation queue. HTTP integrations must
    // additionally bound connections and enforce stream/body timeouts.
    if (this.pending >= 128) return Promise.reject(Object.assign(new Error('Storage queue is full'), { code: 'STORE_BUSY' }));
    this.pending++;
    const result = this.queue.then(() => {
      if (this.closed) fail('STORE_CLOSED', 'Storage is closed');
      return task();
    });
    this.queue = result.then(() => { this.pending--; }, () => { this.pending--; });
    return result;
  }

  _entry({ id, principal, origin }, allowExpired = false, allowDeleting = false) {
    if (typeof id !== 'string' || !ID.test(id)) fail('NOT_FOUND', 'Upload not found');
    const key = binding(principal, origin);
    const entry = this.entries.get(id);
    if (!entry || (entry.deleting && !allowDeleting) || entry.principalHash !== key.principalHash || entry.originHash !== key.originHash) fail('NOT_FOUND', 'Upload not found');
    if (!allowExpired && entry.expiresAt <= Date.now()) fail('UPLOAD_EXPIRED', 'Upload expired');
    return entry;
  }

  _snapshot(entry) {
    return {
      id: entry.id, totalBytes: entry.totalBytes, chunkBytes: entry.chunkBytes,
      sha256: entry.sha256, nextChunk: entry.hashes.length,
      receivedBytes: Math.min(entry.totalBytes, entry.hashes.length * entry.chunkBytes),
      complete: entry.complete, expiresAt: entry.expiresAt,
    };
  }

  _checkBudget(extra) {
    const entries = [...this.entries.values(), ...(extra ? [extra] : [])];
    if (entries.length > this.limits.maxUploads) fail('LIMIT_EXCEEDED', 'Upload count limit exceeded');
    let total = 0;
    const principals = new Map();
    for (const entry of entries) {
      total += entry.totalBytes;
      const owner = principals.get(entry.principalHash) || { bytes: 0, count: 0 };
      owner.bytes += entry.totalBytes;
      owner.count++;
      principals.set(entry.principalHash, owner);
      if (!Number.isSafeInteger(total) || total > this.limits.maxTotalBytes || owner.bytes > this.limits.maxPrincipalBytes || owner.count > this.limits.maxPrincipalUploads) fail('LIMIT_EXCEEDED', 'Reserved upload storage limit exceeded');
    }
  }

  _checkLeaseBudget(addition) {
    let count = 0;
    const owners = new Map();
    const jobs = new Map();
    for (const entry of this.entries.values()) {
      const pins = [...entry.leases.values(), ...(addition && addition.entry === entry ? [addition.pin] : [])];
      if (pins.length > this.limits.maxLeasesPerUpload) fail('LIMIT_EXCEEDED', 'Upload lease limit exceeded');
      for (const pin of pins) {
        count++;
        owners.set(entry.principalHash, (owners.get(entry.principalHash) || 0) + 1);
        if (jobs.has(pin.jobId) && jobs.get(pin.jobId) !== pin.capabilityHash) fail('CORRUPT_STORE', 'Inconsistent job lease identity');
        jobs.set(pin.jobId, pin.capabilityHash);
      }
    }
    if (count > this.limits.maxLeases || [...owners.values()].some(value => value > this.limits.maxLeasesPerPrincipal)) fail('LIMIT_EXCEEDED', 'Job lease quota exceeded');
  }

  async _writeLeases(entry, leases) {
    const pins = [...leases.values()].sort((a, b) => a.jobId.localeCompare(b.jobId));
    await atomicWrite(path.join(this.root, entry.id), 'leases.json', JSON.stringify({ version: 1, pins }));
    entry.leases = leases;
  }

  // These methods are server-internal capabilities, never request parameters.
  // Persist exportJobCapability() only in a separate private scheduler journal.
  createJobCapability() {
    return this._run(() => {
      const jobId = crypto.randomUUID();
      return mintCapability(this, jobId, jobSecret(this, jobId));
    });
  }

  exportJobCapability(capability) {
    const data = capabilityData(this, capability);
    return { jobId: data.jobId, secret: data.secret };
  }

  restoreJobCapability({ jobId, secret } = {}) {
    return this._run(() => {
      if (typeof jobId !== 'string' || !ID.test(jobId) || typeof secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(secret) || Buffer.from(secret, 'base64url').toString('base64url') !== secret) fail('INVALID_CAPABILITY', 'Invalid server job capability');
      if (!crypto.timingSafeEqual(Buffer.from(secret), Buffer.from(jobSecret(this, jobId)))) fail('INVALID_CAPABILITY', 'Invalid server job capability');
      return mintCapability(this, jobId, secret);
    });
  }

  pin(request, capability) {
    return this._run(async () => {
      const entry = this._entry(request, true);
      const data = capabilityData(this, capability);
      const existing = entry.leases.get(data.jobId);
      if (existing) {
        if (existing.capabilityHash !== data.hash) fail('INVALID_CAPABILITY', 'Invalid server job capability');
        return { id: entry.id, jobId: data.jobId, pinned: true };
      }
      if (entry.expiresAt <= Date.now()) fail('UPLOAD_EXPIRED', 'Upload expired');
      if (!entry.complete) fail('UPLOAD_INCOMPLETE', 'Upload has not been finalized');
      const pin = { jobId: data.jobId, capabilityHash: data.hash, createdAt: Math.max(entry.createdAt, Date.now()) };
      if (pin.createdAt >= entry.expiresAt) fail('UPLOAD_EXPIRED', 'Upload expired');
      this._checkLeaseBudget({ entry, pin });
      const leases = new Map(entry.leases);
      leases.set(data.jobId, pin);
      await this._writeLeases(entry, leases);
      return { id: entry.id, jobId: data.jobId, pinned: true };
    });
  }

  releaseLease({ id }, capability) {
    return this._run(async () => {
      const data = capabilityData(this, capability);
      if (typeof id !== 'string' || !ID.test(id)) fail('NOT_FOUND', 'Upload not found');
      const entry = this.entries.get(id);
      if (!entry) fail('NOT_FOUND', 'Upload not found');
      const pin = entry.leases.get(data.jobId);
      if (!pin) return { id, jobId: data.jobId, pinned: false };
      if (pin.capabilityHash !== data.hash) fail('INVALID_CAPABILITY', 'Invalid server job capability');
      const leases = new Map(entry.leases);
      leases.delete(data.jobId);
      await this._writeLeases(entry, leases);
      return { id, jobId: data.jobId, pinned: false };
    });
  }

  openLeaseReadStream(request, capability) {
    return this._run(() => {
      const entry = this._entry(request, true);
      const data = capabilityData(this, capability);
      if (entry.leases.get(data.jobId)?.capabilityHash !== data.hash) fail('INVALID_CAPABILITY', 'Invalid server job capability');
      return this._openEntryStream(entry);
    });
  }

  create(request) { return this._create(request, false); }

  // Internal ingestion lifetime, separate from completed-upload job leases.
  // Mint the hold atomically with allocation: even cleanup queued immediately
  // behind create cannot reclaim an active transfer. Holds are not persisted;
  // operator crash recovery treats interrupted uploads as ordinary incomplete
  // uploads. Reservation, ownership, hash and TTL checks remain unchanged.
  createImport(request) { return this._create(request, true); }

  async _create({ principal, origin, totalBytes, chunkBytes = MAX_CHUNK_BYTES, sha256 }, importing) {
    if (this.storageBudget) await this.storageBudget.prepareReservation();
    return this._run(async () => {
      const key = binding(principal, origin);
      integer(totalBytes, 1, this.limits.maxFileBytes, 'totalBytes');
      integer(chunkBytes, 1, MAX_CHUNK_BYTES, 'chunkBytes');
      if (typeof sha256 !== 'string' || !HASH.test(sha256)) fail('INVALID_ARGUMENT', 'Invalid SHA-256');
      if (Math.ceil(totalBytes / chunkBytes) > this.limits.maxChunks) fail('LIMIT_EXCEEDED', 'Chunk count limit exceeded');
      const createdAt = Date.now();
      const meta = { version: 1, id: crypto.randomUUID(), ...key, totalBytes, chunkBytes, sha256, createdAt, expiresAt: createdAt + this.getTtlMs() };
      integer(meta.expiresAt, createdAt, Number.MAX_SAFE_INTEGER, 'expiresAt');
      this._checkBudget(meta);
      const directory = path.join(this.root, meta.id);
      this.storageBudget?.charge(this.budgetScope, meta.id, meta.totalBytes);
      try {
        await fsp.mkdir(directory, { mode: 0o700 });
        await atomicWrite(directory, 'meta.json', JSON.stringify(meta));
      } catch (error) {
        await fsp.rm(directory, { recursive: true, force: true });
        this.storageBudget?.release(this.budgetScope, meta.id);
        throw error;
      }
      const entry = { ...meta, hashes: [], complete: false, readers: 0, leases: new Map(), importing };
      this.entries.set(meta.id, entry);
      return this._snapshot(entry);
    });
  }

  // Rollback must remain possible after TTL expiration, while normal reads,
  // writes, finalization and successful release still reject expired uploads.
  // Never release quota or suppress deletion errors until the files are gone.
  finishImport(request, { rollback = false, validate } = {}) {
    return this._run(async () => {
      // A prior rollback may already have renamed the directory but failed to
      // remove its tombstone. Only this owner-bound rollback path may revisit
      // that entry; normal operations still treat deleting uploads as absent.
      const entry = this._entry(request, rollback, rollback);
      if (rollback) {
        if (entry.readers) fail('UPLOAD_BUSY', 'Upload has active readers');
        await this._delete(entry); // Existing job leases still prevent deletion.
        return;
      }
      if (!entry.importing) fail('INVALID_ARGUMENT', 'Upload is not being imported');
      if (!entry.complete) fail('UPLOAD_INCOMPLETE', 'Upload has not been finalized');
      // Authentication/cancellation can change while waiting for the mutation
      // queue. Validate synchronously at the release point, while cleanup still
      // cannot remove the entry. A later TTL cleanup is a normal completed-upload
      // expiration, rather than a failed active transaction requiring rollback.
      if (validate !== undefined) {
        if (typeof validate !== 'function') fail('INVALID_ARGUMENT', 'Invalid import validation');
        validate();
      }
      entry.importing = false;
      return this._snapshot(entry);
    });
  }

  status(request) { return this._run(() => this._snapshot(this._entry(request))); }

  putChunk(request) {
    return this._run(async () => {
      const entry = this._entry(request);
      const { index, size, sha256, stream } = request;
      integer(index, 0, Math.ceil(entry.totalBytes / entry.chunkBytes) - 1, 'index');
      const expected = Math.min(entry.chunkBytes, entry.totalBytes - index * entry.chunkBytes);
      if (size !== expected || typeof sha256 !== 'string' || !HASH.test(sha256)) fail('INVALID_ARGUMENT', 'Invalid chunk size or SHA-256');
      if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') fail('INVALID_ARGUMENT', 'A byte stream is required');
      if (index > entry.hashes.length) fail('CHUNK_ORDER', 'Chunks must be consecutive');
      const retry = index < entry.hashes.length;
      if (retry && sha256 !== entry.hashes[index]) fail('CHUNK_CONFLICT', 'Retry differs from committed chunk');
      const directory = path.join(this.root, entry.id);
      const temporary = path.join(directory, `.pending-${crypto.randomUUID()}`);
      let handle;
      try {
        if (!retry) {
          handle = await fsp.open(temporary, 'wx', 0o600);
          await handle.writeFile(Buffer.from(sha256 + String(size).padStart(16, '0'), 'ascii'));
        }
        let received = 0;
        const hash = crypto.createHash('sha256');
        for await (const bytes of stream) {
          if (!(bytes instanceof Uint8Array)) fail('INVALID_ARGUMENT', 'Stream must contain bytes');
          received += bytes.byteLength;
          if (received > size) fail('CHUNK_SIZE', 'Chunk exceeds declared size');
          hash.update(bytes);
          if (handle) await handle.writeFile(bytes);
        }
        if (received !== size) fail('CHUNK_SIZE', 'Chunk is shorter than declared');
        if (hash.digest('hex') !== sha256) fail('CHUNK_HASH', 'Chunk SHA-256 mismatch');
        if (entry.expiresAt <= Date.now()) fail('UPLOAD_EXPIRED', 'Upload expired');
        if (!retry) {
          await handle.sync();
          await handle.close();
          handle = null;
          await fsp.rename(temporary, path.join(directory, chunkName(index)));
          entry.hashes.push(sha256);
        }
        return this._snapshot(entry);
      } finally {
        if (handle) await handle.close();
        await fsp.rm(temporary, { force: true });
      }
    });
  }

  finalize(request) {
    return this._run(async () => {
      const entry = this._entry(request);
      if (entry.complete) return this._snapshot(entry);
      if (entry.hashes.length !== Math.ceil(entry.totalBytes / entry.chunkBytes)) fail('UPLOAD_INCOMPLETE', 'Upload is incomplete');
      const hash = crypto.createHash('sha256');
      const directory = path.join(this.root, entry.id);
      for (let index = 0; index < entry.hashes.length; index++) {
        await inspectChunk(path.join(directory, chunkName(index)), Math.min(entry.chunkBytes, entry.totalBytes - index * entry.chunkBytes), hash);
      }
      if (hash.digest('hex') !== entry.sha256) fail('UPLOAD_HASH', 'Whole-file SHA-256 mismatch');
      if (entry.expiresAt <= Date.now()) fail('UPLOAD_EXPIRED', 'Upload expired');
      await atomicWrite(directory, 'complete.json', JSON.stringify({ sha256: entry.sha256, totalBytes: entry.totalBytes }));
      entry.complete = true;
      return this._snapshot(entry);
    });
  }

  openReadStream(request) {
    return this._run(() => {
      const entry = this._entry(request);
      return this._openEntryStream(entry);
    });
  }

  _openEntryStream(entry) {
      if (!entry.complete) fail('UPLOAD_INCOMPLETE', 'Upload has not been finalized');
      entry.readers++;
      const root = this.root;
      const stream = Readable.from((async function* () {
        for (let index = 0; index < entry.hashes.length; index++) {
          yield* fs.createReadStream(path.join(root, entry.id, chunkName(index)), { start: HEADER_BYTES });
        }
      })(), { objectMode: false });
      stream.once('close', () => { entry.readers--; });
      return stream;
  }

  remove(request) {
    return this._run(async () => {
      const entry = this._entry(request);
      if (entry.readers || entry.importing) fail('UPLOAD_BUSY', 'Upload is in use');
      await this._delete(entry);
    });
  }

  async _delete(entry) {
    if (entry.leases.size) fail('UPLOAD_PINNED', 'Upload is retained by a server job');
    const tombstone = path.join(this.root, `.deleted-${entry.id}`);
    if (!entry.deleting) {
      await fsp.rename(path.join(this.root, entry.id), tombstone);
      entry.deleting = true;
    }
    await fsp.rm(tombstone, { recursive: true, force: true });
    this.entries.delete(entry.id);
    this.storageBudget?.release(this.budgetScope, entry.id);
  }

  cleanup() {
    return this._run(async () => {
      let removed = 0;
      for (const entry of this.entries.values()) {
        // A tombstone is already detached from the active upload namespace.
        // Retrying its removal cannot race a writer, even if a failed import
        // rollback retained its hold. Keep that hold and quota until rm succeeds.
        if ((entry.deleting || (entry.expiresAt <= Date.now() && !entry.importing)) && !entry.readers && !entry.leases.size) {
          await this._delete(entry);
          removed++;
        }
      }
      return removed;
    });
  }

  close() {
    return this._run(async () => {
      if ([...this.entries.values()].some(entry => entry.readers || entry.importing)) fail('UPLOAD_BUSY', 'Storage is in use');
      this.closed = true;
      await this.lock.close();
      this.lock = null;
      await fsp.unlink(path.join(this.root, '.owner-lock'));
    });
  }
}

module.exports = { RenderUploadStore, MAX_CHUNK_BYTES };

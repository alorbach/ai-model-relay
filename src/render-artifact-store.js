'use strict';

// Private server primitive: no HTTP, execution, external paths or fetches. The
// operator MUST protect root and every ancestor (especially Windows ACLs).
// open({root, privateRootConfirmed:true}) explicitly attests that prerequisite.
// Existing POSIX roots with group/other mode bits are rejected; Windows ACLs
// cannot be verified by portable Node mode flags and remain the operator's duty.
// Logical quotas reserve ALL declared inputs plus maximum output, before I/O.
// They bound writes through this API, not filesystem allocation overhead, other
// programs writing directly to root, free space, or an arbitrary subprocess.
// Input/output bytes are plaintext. Stream timeouts belong to the caller.
// One persistent root lock fails closed after interruption. An operator must
// verify the old owner AND its worker process tree have stopped before removing
// .owner-lock. Persisted active worker.json also fails closed; only after that
// same verification may an operator remove that marker to recover the workspace.
// File sync + atomic rename handles process interruption, not universal power-loss
// durability on every OS/filesystem. Never automatically steal stale locks.
//
// Defaults (per private root): reserved payload 64 GiB total / 32 GiB per owner /
// 32 GiB per workspace; workspace count 64 total / 16 per owner; 32 inputs;
// open readers 64 total / 16 per owner / 8 per workspace (inputs + downloads);
// unpublished reservation TTL 24h; artifact TTL 24h from publication. The entire
// input bytes remain charged until deletion; after atomic publication only the
// actual output size stays charged instead of its maximum reservation.
// Quotas exclude 80-byte file headers, metadata and filesystem block overhead.
// No automatic cleanup timer: the owning coordinator must call cleanup().
//
// Lifecycle: reserve({owner,jobId,inputs:[{sizeBytes,sha256}],maxOutputBytes})
// -> writeInput(boundRequest,index,stream) for each input
// -> acquireWorker(boundRequest) returns a nonserializable opaque capability
// -> openInputStream(boundRequest,capability,index)
// -> publishOutput(boundRequest,capability,{stream,sizeBytes?,sha256?})
// -> releaseWorker(boundRequest,capability), only AFTER the worker has stopped.
// boundRequest is {id,owner,jobId}. Job UUIDs/owner identities are authenticated
// server inputs, not claims this library can authenticate by itself. UUIDs must
// be server-generated and not reused by the coordinator. Reserve/write/publish
// retries are verified while a reservation exists. A worker capability cannot be
// reconstructed from JSON or recovered after a process interruption.
//
// Artifact download: openArtifactStream(boundRequest, {start,end}?); consume OR destroy it.
// Active worker/reader leases prevent cleanup/delete/close. Existing readers and
// workers may finish after TTL; new downloads/acquisitions reject expiry. A
// published file is immutable. Publication does not imply execution safety.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const HEADER = 80;
const WORKERS = new WeakMap();
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function integer(value, min, max, name) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail('INVALID_ARGUMENT', `Invalid ${name}`);
  return value;
}
function hash(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function ownerHash(owner) {
  if (typeof owner !== 'string' || !owner || owner.length > 512) fail('INVALID_ARGUMENT', 'Invalid owner');
  return hash(owner);
}
function inputName(index) { return `input-${String(index).padStart(3, '0')}.bin`; }
async function regular(filename) {
  const stat = await fsp.lstat(filename);
  if (!stat.isFile() || stat.isSymbolicLink()) fail('CORRUPT_STORE', 'Unexpected storage entry');
  return stat;
}
async function jsonFile(filename, maximum = 32768) {
  if ((await regular(filename)).size > maximum) fail('CORRUPT_STORE', 'Oversized metadata');
  try { return JSON.parse(await fsp.readFile(filename, 'utf8')); }
  catch { fail('CORRUPT_STORE', 'Invalid metadata'); }
}
async function atomic(directory, name, bytes) {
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
async function inspect(filename, maximum, expected) {
  const stat = await regular(filename);
  if (stat.size <= HEADER || stat.size - HEADER > maximum) fail('CORRUPT_STORE', 'Invalid stored byte count');
  const sizeBytes = stat.size - HEADER;
  const handle = await fsp.open(filename, 'r');
  const header = Buffer.alloc(HEADER);
  try {
    if ((await handle.read(header, 0, HEADER, 0)).bytesRead !== HEADER) fail('CORRUPT_STORE', 'Truncated storage header');
  } finally { await handle.close(); }
  const sha256 = header.subarray(0, 64).toString('ascii');
  if (!HASH.test(sha256) || header.subarray(64).toString('ascii') !== String(sizeBytes).padStart(16, '0') || expected && (expected.sizeBytes !== sizeBytes || expected.sha256 !== sha256)) fail('CORRUPT_STORE', 'Invalid storage header');
  const digest = crypto.createHash('sha256');
  for await (const bytes of fs.createReadStream(filename, { start: HEADER })) digest.update(bytes);
  if (digest.digest('hex') !== sha256) fail('CORRUPT_STORE', 'Stored hash mismatch');
  return { sizeBytes, sha256 };
}

class RenderArtifactStore {
  static async open(options) {
    const store = new RenderArtifactStore(options);
    await store._initialize();
    return store;
  }

  constructor(options = {}) {
    if (options.privateRootConfirmed !== true) fail('INVALID_ARGUMENT', 'Explicit private-root permission confirmation is required');
    if (typeof options.root !== 'string' || !path.isAbsolute(options.root) || path.resolve(options.root) === path.parse(path.resolve(options.root)).root) fail('INVALID_ARGUMENT', 'A dedicated absolute private root is required');
    this.root = path.resolve(options.root);
    this.storageBudget = options.storageBudget;
    this.budgetScope = `artifacts:${this.root}`;
    this.getTtlMs = options.getTtlMs;
    this.limits = {
      maxTotalBytes: options.maxTotalBytes ?? 64 * 1024 ** 3,
      maxOwnerBytes: options.maxOwnerBytes ?? 32 * 1024 ** 3,
      maxWorkspaceBytes: options.maxWorkspaceBytes ?? 32 * 1024 ** 3,
      maxWorkspaces: options.maxWorkspaces ?? 64,
      maxOwnerWorkspaces: options.maxOwnerWorkspaces ?? 16,
      maxInputs: options.maxInputs ?? 32,
      workspaceTtlMs: options.workspaceTtlMs ?? 24 * 60 * 60 * 1000,
      artifactTtlMs: options.artifactTtlMs ?? 24 * 60 * 60 * 1000,
      maxReaders: options.maxReaders ?? 64,
      maxReadersPerOwner: options.maxReadersPerOwner ?? 16,
      maxReadersPerWorkspace: options.maxReadersPerWorkspace ?? 8,
    };
    for (const [name, value] of Object.entries(this.limits)) integer(value, 1, Number.MAX_SAFE_INTEGER, name);
    integer(this.limits.maxInputs, 1, 128, 'maxInputs');
    integer(this.limits.maxReaders, 1, 4096, 'maxReaders');
    integer(this.limits.maxReadersPerOwner, 1, 1024, 'maxReadersPerOwner');
    integer(this.limits.maxReadersPerWorkspace, 1, 256, 'maxReadersPerWorkspace');
    this.entries = new Map();
    this.queue = Promise.resolve();
    this.pending = 0;
    this.writers = 0;
    this.readers = 0;
    this.readerDrains = new Set();
    this.ownerReaders = new Map();
    this.closed = true;
  }

  async _initialize() {
    await fsp.mkdir(this.root, { recursive: true, mode: 0o700 });
    const stat = await fsp.lstat(this.root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('INVALID_ARGUMENT', 'Root must be a private directory');
    if (process.platform !== 'win32' && (stat.mode & 0o077)) fail('INVALID_ARGUMENT', 'Root permissions must be private');
    try { this.lock = await fsp.open(path.join(this.root, '.owner-lock'), 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') fail('STORE_LOCKED', 'Storage is owned or needs operator recovery'); throw error; }
    try {
      await this.lock.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
      await this.lock.sync();
      for (const id of await fsp.readdir(this.root)) {
        if (id === '.owner-lock') continue;
        if (id.startsWith('.deleted-') && UUID.test(id.slice(9))) {
          const directory = path.join(this.root, id);
          const tombstone = await fsp.lstat(directory);
          if (!tombstone.isDirectory() || tombstone.isSymbolicLink()) fail('CORRUPT_STORE', 'Invalid deletion entry');
          await fsp.rm(directory, { recursive: true, force: true });
          continue;
        }
        if (!UUID.test(id)) fail('CORRUPT_STORE', 'Unexpected storage entry');
        await this._recover(id);
      }
      this._budget();
      this.storageBudget?.recover(this.budgetScope, [...this.entries.values()].map(entry => [entry.id, this._reservedBytes(entry)]), () => this.cleanup());
      this.closed = false;
    } catch (error) {
      await this.lock.close();
      await fsp.unlink(path.join(this.root, '.owner-lock'));
      throw error;
    }
  }

  _declaration(inputs, maxOutputBytes) {
    if (!Array.isArray(inputs) || !inputs.length || inputs.length > this.limits.maxInputs) fail('INVALID_ARGUMENT', 'Invalid input count');
    integer(maxOutputBytes, 1, this.limits.maxWorkspaceBytes, 'maximum output');
    let reservedBytes = maxOutputBytes;
    const declarations = inputs.map(input => {
      if (!input || typeof input.sha256 !== 'string' || !HASH.test(input.sha256)) fail('INVALID_ARGUMENT', 'Invalid input hash');
      integer(input.sizeBytes, 1, this.limits.maxWorkspaceBytes, 'input size');
      reservedBytes += input.sizeBytes;
      integer(reservedBytes, 1, this.limits.maxWorkspaceBytes, 'workspace reservation');
      return { sizeBytes: input.sizeBytes, sha256: input.sha256 };
    });
    return { inputs: declarations, maxOutputBytes, reservedBytes };
  }

  async _recover(id) {
    const directory = path.join(this.root, id);
    const stat = await fsp.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('CORRUPT_STORE', 'Invalid workspace directory');
    for (const name of await fsp.readdir(directory)) {
      if (/^\.pending-[0-9a-f-]{36}$/.test(name)) {
        await regular(path.join(directory, name));
        await fsp.unlink(path.join(directory, name));
      } else if (!['meta.json', 'worker.json', 'output.bin', 'published.json'].includes(name) && !/^input-\d{3}\.bin$/.test(name)) fail('CORRUPT_STORE', 'Unexpected workspace entry');
    }
    const files = await fsp.readdir(directory);
    if (!files.includes('meta.json')) {
      if (files.length) fail('CORRUPT_STORE', 'Missing workspace metadata');
      await fsp.rmdir(directory);
      return;
    }
    const meta = await jsonFile(path.join(directory, 'meta.json'));
    if (!meta || meta.version !== 1 || meta.id !== id || typeof meta.jobId !== 'string' || !UUID.test(meta.jobId) || typeof meta.ownerHash !== 'string' || !HASH.test(meta.ownerHash)) fail('CORRUPT_STORE', 'Invalid workspace metadata');
    const declaration = this._declaration(meta.inputs, meta.maxOutputBytes);
    if (meta.reservedBytes !== declaration.reservedBytes) fail('CORRUPT_STORE', 'Invalid reserved byte count');
    integer(meta.createdAt, 1, Number.MAX_SAFE_INTEGER, 'stored creation time');
    integer(meta.expiresAt, meta.createdAt, Number.MAX_SAFE_INTEGER, 'stored expiry');
    if (meta.artifactTtlMs !== undefined) integer(meta.artifactTtlMs, 1, Number.MAX_SAFE_INTEGER, 'stored artifact TTL');
    const entry = { ...meta, ...declaration, ready: new Set(), readers: 0, worker: null, output: null, published: null };
    for (let index = 0; index < entry.inputs.length; index++) {
      if (files.includes(inputName(index))) {
        await inspect(path.join(directory, inputName(index)), entry.inputs[index].sizeBytes, entry.inputs[index]);
        entry.ready.add(index);
      }
    }
    if (files.filter(name => /^input-\d{3}\.bin$/.test(name)).length !== entry.ready.size) fail('CORRUPT_STORE', 'Unexpected input index');
    if (files.includes('worker.json')) {
      const worker = await jsonFile(path.join(directory, 'worker.json'), 512);
      if (!worker || worker.version !== 1 || worker.released !== true) fail('STALE_WORKSPACE', 'A previous worker must be reconciled by the operator');
    }
    if (files.includes('output.bin')) entry.output = await inspect(path.join(directory, 'output.bin'), entry.maxOutputBytes);
    if (files.includes('published.json')) {
      const published = await jsonFile(path.join(directory, 'published.json'), 1024);
      if (!entry.output || entry.ready.size !== entry.inputs.length || !published || published.version !== 1 || published.sizeBytes !== entry.output.sizeBytes || published.sha256 !== entry.output.sha256) fail('CORRUPT_STORE', 'Invalid publication');
      integer(published.publishedAt, entry.createdAt, Number.MAX_SAFE_INTEGER, 'publication time');
      integer(published.expiresAt, published.publishedAt, Number.MAX_SAFE_INTEGER, 'artifact expiry');
      entry.published = published;
    }
    for (const existing of this.entries.values()) if (existing.jobId === entry.jobId) fail('CORRUPT_STORE', 'Duplicate job reservation');
    this.entries.set(id, entry);
  }

  _run(task, internalCompletion = false) {
    // Already admitted writers/workers must always be able to complete. Bypass
    // callers are limited to eight writers and one deduplicated release per
    // authenticated active worker; ordinary requests retain the external cap.
    if (!internalCompletion && this.pending >= 128) return Promise.reject(Object.assign(new Error('Storage queue full'), { code: 'STORE_BUSY' }));
    this.pending++;
    const result = this.queue.then(() => { if (this.closed) fail('STORE_CLOSED', 'Storage closed'); return task(); });
    this.queue = result.then(() => { this.pending--; }, () => { this.pending--; });
    return result;
  }
  _expiry(entry) { return entry.published ? entry.published.expiresAt : entry.expiresAt; }
  _entry({ id, owner, jobId }, allowExpired = false) {
    if (typeof id !== 'string' || !UUID.test(id)) fail('NOT_FOUND', 'Workspace not found');
    const key = ownerHash(owner);
    const entry = this.entries.get(id);
    if (!entry || entry.deleting || entry.ownerHash !== key || entry.jobId !== jobId) fail('NOT_FOUND', 'Workspace not found');
    if (!allowExpired && this._expiry(entry) <= Date.now()) fail('WORKSPACE_EXPIRED', 'Workspace expired');
    return entry;
  }
  _snapshot(entry) {
    return { id: entry.id, jobId: entry.jobId, reservedBytes: this._reservedBytes(entry), inputs: entry.inputs.map((input, index) => ({ ...input, ready: entry.ready.has(index) })), maxOutputBytes: entry.maxOutputBytes, workerActive: !!entry.worker, published: !!entry.published, output: entry.published ? { sizeBytes: entry.published.sizeBytes, sha256: entry.published.sha256 } : null, expiresAt: this._expiry(entry) };
  }
  _reservedBytes(entry) {
    // The original declaration remains immutable in meta.json. Recovery first
    // verifies published.json against output.bin, then derives this same charge.
    return entry.published ? entry.reservedBytes - entry.maxOutputBytes + entry.published.sizeBytes : entry.reservedBytes;
  }
  _budget(extra) {
    const entries = [...this.entries.values(), ...(extra ? [extra] : [])];
    if (entries.length > this.limits.maxWorkspaces) fail('LIMIT_EXCEEDED', 'Workspace count quota exceeded');
    let total = 0;
    const owners = new Map();
    for (const entry of entries) {
      const reservedBytes = this._reservedBytes(entry);
      total += reservedBytes;
      integer(total, 1, Number.MAX_SAFE_INTEGER, 'total reservation');
      const owner = owners.get(entry.ownerHash) || { bytes: 0, count: 0 };
      owner.bytes += reservedBytes;
      owner.count++;
      owners.set(entry.ownerHash, owner);
      if (total > this.limits.maxTotalBytes || owner.bytes > this.limits.maxOwnerBytes || owner.count > this.limits.maxOwnerWorkspaces) fail('LIMIT_EXCEEDED', 'Reserved storage quota exceeded');
    }
  }

  async reserve({ owner, jobId, inputs, maxOutputBytes, retentionMs }) {
    if (this.storageBudget) await this.storageBudget.prepareReservation();
    return this._run(async () => {
      const key = ownerHash(owner);
      if (typeof jobId !== 'string' || !UUID.test(jobId)) fail('INVALID_ARGUMENT', 'A server-generated job UUID is required');
      const declaration = this._declaration(inputs, maxOutputBytes);
      const existing = [...this.entries.values()].find(entry => entry.jobId === jobId);
      if (existing) {
        if (existing.ownerHash !== key) fail('NOT_FOUND', 'Job reservation not found');
        if (existing.maxOutputBytes !== maxOutputBytes || JSON.stringify(existing.inputs) !== JSON.stringify(declaration.inputs)) fail('RESERVATION_CONFLICT', 'Job reservation differs');
        if (this._expiry(existing) <= Date.now() && !existing.worker) fail('WORKSPACE_EXPIRED', 'Workspace expired');
        return this._snapshot(existing);
      }
      const createdAt = Date.now();
      const artifactTtlMs = retentionMs ?? (this.getTtlMs ? this.getTtlMs() : this.limits.artifactTtlMs);
      integer(artifactTtlMs, 1, Number.MAX_SAFE_INTEGER, 'artifact TTL');
      const workspaceTtlMs = retentionMs ?? (this.getTtlMs ? artifactTtlMs : this.limits.workspaceTtlMs);
      const meta = { version: 1, id: crypto.randomUUID(), ownerHash: key, jobId, ...declaration, artifactTtlMs, createdAt, expiresAt: createdAt + workspaceTtlMs };
      integer(meta.expiresAt, createdAt, Number.MAX_SAFE_INTEGER, 'workspace expiry');
      this._budget(meta);
      const directory = path.join(this.root, meta.id);
      this.storageBudget?.charge(this.budgetScope, meta.id, meta.reservedBytes);
      try {
        await fsp.mkdir(directory, { mode: 0o700 });
        await atomic(directory, 'meta.json', JSON.stringify(meta));
      } catch (error) {
        await fsp.rm(directory, { recursive: true, force: true });
        this.storageBudget?.release(this.budgetScope, meta.id);
        throw error;
      }
      const entry = { ...meta, ready: new Set(), readers: 0, worker: null, output: null, published: null };
      this.entries.set(entry.id, entry);
      return this._snapshot(entry);
    });
  }
  status(request) { return this._run(() => this._snapshot(this._entry(request))); }

  quota(owner) {
    const key = ownerHash(owner);
    const total = { max_bytes: this.limits.maxTotalBytes, max_count: this.limits.maxWorkspaces, used_bytes: 0, used_count: 0 };
    const bot = { max_bytes: this.limits.maxOwnerBytes, max_count: this.limits.maxOwnerWorkspaces, used_bytes: 0, used_count: 0 };
    for (const entry of this.entries.values()) {
      const charge = this._reservedBytes(entry);
      total.used_bytes += charge;
      total.used_count++;
      if (entry.ownerHash === key) {
        bot.used_bytes += charge;
        bot.used_count++;
      }
    }
    return { total, bot };
  }

  async _streamWrite(request, allowExpired, prepare, perform, commit) {
    const operation = await this._run(() => {
      const entry = this._entry(request, allowExpired);
      if (entry.writing) fail('WORKSPACE_BUSY', 'Workspace has an active writer');
      if (this.writers >= 8) fail('STORE_BUSY', 'Active writer quota exceeded');
      const data = prepare(entry);
      entry.writing = true;
      this.writers++;
      return { entry, data };
    });
    let result, failure, failed = false;
    try { result = await perform(operation.entry, operation.data); }
    catch (error) { failure = error; failed = true; }
    return this._run(async () => {
      try {
        if (failed) throw failure;
        return await commit(operation.entry, result);
      } finally {
        operation.entry.writing = false;
        this.writers--;
      }
    }, true);
  }

  async _write(entry, name, stream, expected, retry) {
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') fail('INVALID_ARGUMENT', 'A byte stream is required');
    const directory = path.join(this.root, entry.id);
    const temporary = path.join(directory, `.pending-${crypto.randomUUID()}`);
    let handle;
    try {
      if (!retry) {
        handle = await fsp.open(temporary, 'wx', 0o600);
        await handle.writeFile(Buffer.alloc(HEADER));
      }
      let received = 0;
      const digest = crypto.createHash('sha256');
      for await (const bytes of stream) {
        if (!(bytes instanceof Uint8Array)) fail('INVALID_ARGUMENT', 'Stream must contain bytes');
        received += bytes.byteLength;
        if (received > (expected.sizeBytes ?? expected.maxBytes)) fail('SIZE_MISMATCH', 'Declared size exceeded');
        digest.update(bytes);
        if (handle) await handle.writeFile(bytes);
      }
      if (!received || expected.sizeBytes !== undefined && received !== expected.sizeBytes) fail('SIZE_MISMATCH', 'Declared size not reached');
      const sha256 = digest.digest('hex');
      if (expected.sha256 !== undefined && sha256 !== expected.sha256) fail('HASH_MISMATCH', 'SHA-256 mismatch');
      if (!retry) {
        const header = Buffer.from(sha256 + String(received).padStart(16, '0'), 'ascii');
        if ((await handle.write(header, 0, HEADER, 0)).bytesWritten !== HEADER) fail('WRITE_FAILED', 'Storage header could not be written');
        await handle.sync();
        await handle.close();
        handle = null;
        await fsp.rename(temporary, path.join(directory, name));
      }
      return { sizeBytes: received, sha256 };
    } finally {
      if (handle) await handle.close();
      await fsp.rm(temporary, { force: true });
    }
  }

  writeInput(request, index, stream) {
    return this._streamWrite(request, false, entry => {
      integer(index, 0, entry.inputs.length - 1, 'input index');
      if (entry.worker || entry.published) fail('WORKSPACE_BUSY', 'Workspace input is immutable during or after execution');
    }, entry => this._write(entry, inputName(index), stream, entry.inputs[index], entry.ready.has(index)), entry => {
      entry.ready.add(index);
      return this._snapshot(entry);
    });
  }

  acquireWorker(request) {
    return this._run(async () => {
      const entry = this._entry(request);
      if (entry.worker || entry.published || entry.writing) fail('WORKSPACE_BUSY', 'Workspace already in use or published');
      if (entry.ready.size !== entry.inputs.length) fail('INPUTS_INCOMPLETE', 'Inputs are not materialized');
      const capability = Object.freeze({});
      const token = crypto.randomBytes(32).toString('hex');
      await atomic(path.join(this.root, entry.id), 'worker.json', JSON.stringify({ version: 1, tokenHash: hash(token), released: false }));
      WORKERS.set(capability, { store: this, id: entry.id, token });
      entry.worker = capability;
      return capability;
    });
  }
  _worker(entry, capability) {
    const data = capability && WORKERS.get(capability);
    if (!data || data.store !== this || data.id !== entry.id || entry.worker !== capability) fail('INVALID_CAPABILITY', 'Invalid worker capability');
  }
  releaseWorker(request, capability) {
    let data;
    try {
      // Validate before queue admission so forged/foreign capabilities cannot
      // consume an unbounded number of internal completion slots.
      this._worker(this._entry(request, true), capability);
      data = WORKERS.get(capability);
    } catch (error) { return Promise.reject(error); }
    if (data.releasePromise) return data.releasePromise;
    const result = this._run(async () => {
      const entry = this._entry(request, true);
      this._worker(entry, capability);
      if (entry.writing) fail('WORKSPACE_BUSY', 'Workspace has an active writer');
      await atomic(path.join(this.root, entry.id), 'worker.json', JSON.stringify({ version: 1, released: true }));
      entry.worker = null;
    }, true);
    data.releasePromise = result;
    // A release attempted during publication must remain retryable after that
    // writer finishes; a failed marker write also keeps the worker fail-closed.
    result.then(() => { data.releasePromise = null; }, () => { data.releasePromise = null; });
    return result;
  }

  publishOutput(request, capability, { sizeBytes, sha256, stream }) {
    return this._streamWrite(request, true, entry => {
      this._worker(entry, capability);
      if (sizeBytes !== undefined) integer(sizeBytes, 1, entry.maxOutputBytes, 'output size');
      if (sha256 !== undefined && (typeof sha256 !== 'string' || !HASH.test(sha256))) fail('INVALID_ARGUMENT', 'Invalid output hash');
      if (entry.output && (sizeBytes !== undefined && entry.output.sizeBytes !== sizeBytes || sha256 !== undefined && entry.output.sha256 !== sha256)) fail('OUTPUT_CONFLICT', 'Published or staged output differs');
    }, entry => this._write(entry, 'output.bin', stream, entry.output || { sizeBytes, sha256, maxBytes: entry.maxOutputBytes }, !!entry.output), async (entry, output) => {
      entry.output = output;
      if (!entry.published) {
        const publishedAt = Math.max(Date.now(), entry.createdAt);
        const receipt = { version: 1, ...entry.output, publishedAt, expiresAt: publishedAt + (entry.artifactTtlMs ?? this.limits.artifactTtlMs) };
        integer(receipt.expiresAt, publishedAt, Number.MAX_SAFE_INTEGER, 'artifact expiry');
        await atomic(path.join(this.root, entry.id), 'published.json', JSON.stringify(receipt));
        entry.published = receipt;
        this.storageBudget?.charge(this.budgetScope, entry.id, this._reservedBytes(entry));
      }
      return this._snapshot(entry);
    });
  }

  _read(entry, name, { start = 0, end } = {}) {
    const owned = this.ownerReaders.get(entry.ownerHash) || 0;
    if (this.readers >= this.limits.maxReaders || owned >= this.limits.maxReadersPerOwner || entry.readers >= this.limits.maxReadersPerWorkspace) fail('READER_LIMIT_EXCEEDED', 'Open reader quota exceeded');
    this.readers++;
    entry.readers++;
    this.ownerReaders.set(entry.ownerHash, owned + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      entry.readers--;
      this.readers--;
      const remaining = this.ownerReaders.get(entry.ownerHash) - 1;
      if (remaining) this.ownerReaders.set(entry.ownerHash, remaining);
      else this.ownerReaders.delete(entry.ownerHash);
      if (!this.readers) for (const drained of this.readerDrains) drained();
    };
    try {
      const stream = fs.createReadStream(path.join(this.root, entry.id, name), {
        start: HEADER + start, ...(end === undefined ? {} : { end: HEADER + end }), autoClose: true, emitClose: true,
      });
      // Native ReadStream closes its descriptor before 'close', including open
      // and read errors. Releasing at 'error' would admit another reader while
      // the failing descriptor might still be open.
      stream.once('close', release);
      return stream;
    } catch (error) { release(); throw error; }
  }
  openInputStream(request, capability, index) {
    return this._run(() => {
      const entry = this._entry(request, true);
      this._worker(entry, capability);
      integer(index, 0, entry.inputs.length - 1, 'input index');
      return this._read(entry, inputName(index));
    });
  }
  openArtifactStream(request, range) {
    return this._run(() => {
      const entry = this._entry(request);
      if (!entry.published) fail('ARTIFACT_UNPUBLISHED', 'Artifact is not published');
      if (range !== undefined) {
        integer(range.start, 0, entry.published.sizeBytes - 1, 'artifact range start');
        integer(range.end, range.start, entry.published.sizeBytes - 1, 'artifact range end');
      }
      return this._read(entry, 'output.bin', range);
    });
  }

  async _delete(entry) {
    if (entry.worker || entry.readers || entry.writing) fail('WORKSPACE_BUSY', 'Workspace has an active worker, writer or readers');
    const tombstone = path.join(this.root, `.deleted-${entry.id}`);
    if (!entry.deleting) {
      await fsp.rename(path.join(this.root, entry.id), tombstone);
      entry.deleting = true;
    }
    await fsp.rm(tombstone, { recursive: true, force: true });
    this.entries.delete(entry.id);
    this.storageBudget?.release(this.budgetScope, entry.id);
  }
  remove(request) { return this._run(() => this._delete(this._entry(request, true))); }
  removePublishedJob(owner, jobId) {
    return this._run(async () => {
      const key = ownerHash(owner);
      const entry = [...this.entries.values()].find(item => item.jobId === jobId && item.ownerHash === key);
      if (!entry?.published || this._expiry(entry) <= Date.now()) fail('NOT_FOUND', 'Artifact not found');
      const bytes = this._reservedBytes(entry);
      await this._delete(entry);
      return bytes;
    });
  }
  cleanup() {
    return this._run(async () => {
      let count = 0;
      for (const entry of this.entries.values()) {
        if ((entry.deleting || this._expiry(entry) <= Date.now()) && !entry.worker && !entry.readers && !entry.writing) { await this._delete(entry); count++; }
      }
      return count;
    });
  }
  close() {
    return this._run(async () => {
      if ([...this.entries.values()].some(entry => entry.worker || entry.writing)) fail('WORKSPACE_BUSY', 'Workers and writers must stop before storage closes');
      if (this.readers) {
        // Socket destruction precedes filesystem ReadStream 'close'. Keep the
        // queue (and root lock) until those descriptors finish closing; do not
        // admit new readers while draining. A stuck reader fails closed after
        // this short bound and leaves the store open for a subsequent retry.
        await new Promise((resolve, reject) => {
          const drained = () => { clearTimeout(timer); this.readerDrains.delete(drained); resolve(); };
          const timer = setTimeout(() => {
            this.readerDrains.delete(drained);
            reject(Object.assign(new Error('Readers must stop before storage closes'), { code: 'WORKSPACE_BUSY' }));
          }, 1000);
          this.readerDrains.add(drained);
        });
      }
      this.closed = true;
      await this.lock.close();
      await fsp.unlink(path.join(this.root, '.owner-lock'));
    });
  }
}

module.exports = { RenderArtifactStore };

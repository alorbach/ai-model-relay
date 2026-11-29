'use strict';

// Storage only: no HTTP authentication, uploaded-byte persistence, scheduler or worker.
// The caller supplies an authenticated stable principal, an idempotency key and
// the digest of its canonical request. Never accept a principal from client data.
// Root AND ancestors require private operator-managed permissions/Windows ACLs.
// One owner per root; after a crash, an operator must ensure the previous owner
// AND its workers have stopped before removing .owner-lock. Never steal by PID.
// fsync + rename protects process-crash commits; Node cannot promise portable
// power-loss durability. An uncertain I/O failure poisons the store until reopen.
// start() must commit before launching work. finish() follows actual worker exit.
// Recovery fails interrupted running jobs, never retries them. Queued records do
// not contain input data; external payload recovery is a separate integration.
// Tombstones permanently reserve keys. Lifetime quotas fail closed rather than
// evicting old keys and silently allowing the same request to execute again.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const MAX_UPLOAD_BYTES = 32 * 1024 ** 3;
const STATES = new Set(['queued', 'running', 'done', 'failed', 'cancelled']);
const TERMINAL = new Set(['done', 'failed', 'cancelled']);
const ERRORS = Object.freeze({
	execution_failed: 'The job failed.', interrupted_execution: 'The owner stopped while the job was running; execution was not retried.',
	timeout: 'The job exceeded its runtime limit.', configuration: 'The required runtime is unavailable.',
	output_limit: 'The output exceeded its configured limit.', cancelled: 'The job was cancelled.', job_expired: 'The queued job expired before execution.',
});
const PUBLIC_ERRORS = new Set(['INVALID_ARGUMENT', 'STORE_LOCKED', 'CORRUPT_STORE', 'STORE_IO', 'STORE_CLOSED', 'STORE_BUSY', 'STORE_NEEDS_RECOVERY', 'LIMIT_EXCEEDED', 'NOT_FOUND', 'IDEMPOTENCY_CONFLICT', 'JOB_STATE_CONFLICT', 'JOB_EXPIRED', 'ACTIVE_JOBS']);
function fail(code, message, statusCode = 400) { const error = new Error(message); error.code = code; error.statusCode = statusCode; throw error; }
function safeError(error) {
	if (error && PUBLIC_ERRORS.has(error.code)) return error;
	return Object.assign(new Error('Job storage could not be accessed safely.'), { code: 'STORE_IO', statusCode: 503 });
}
function positive(value) { return Number.isSafeInteger(value) && value > 0; }
function hash(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function principalHash(principal) {
	if (typeof principal !== 'string' || !principal.trim() || principal.length > 512) fail('INVALID_ARGUMENT', 'An authenticated principal is required.');
	return hash(principal);
}
function identity(principal, key) {
	if (typeof key !== 'string' || !key.trim() || key.length > 512) fail('INVALID_ARGUMENT', 'A nonempty idempotency key of at most 512 characters is required.');
	return { principalHash: principalHash(principal), keyHash: hash(key) };
}
function indexKey(record) { return `${record.principalHash}:${record.keyHash}`; }
function originHash(origin) {
	if (typeof origin !== 'string' || origin.length > 2048) fail('INVALID_ARGUMENT', 'A canonical authenticated origin is required.');
	let parsed; try { parsed = new URL(origin); } catch (error) { fail('INVALID_ARGUMENT', 'A canonical authenticated origin is required.'); }
	if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin) fail('INVALID_ARGUMENT', 'A canonical authenticated origin is required.');
	return hash(origin);
}
function ownerHash(principal, origin) { return hash(`render-owner-v1\0${principal}\0${origin}`); }
function objectWithFields(value, fields) {
	return !!value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)) && Object.keys(value).every((key) => fields.includes(key));
}
function normalizeEncodeManifest(value, maximum = MAX_UPLOAD_BYTES) {
	if (!objectWithFields(value, ['version', 'upload', 'source_mime_type', 'preset', 'width', 'duration_seconds']) || value.version !== 1 || !objectWithFields(value.upload, ['id', 'sha256', 'size_bytes'])) fail('INVALID_ARGUMENT', 'An encode manifest v1 with bounded upload metadata is required.');
	const upload = value.upload;
	const preset = value.preset === undefined ? 'h264-nvenc' : value.preset;
	const width = value.width === undefined ? 1920 : value.width;
	const duration = value.duration_seconds === undefined ? 600 : value.duration_seconds;
	if (typeof upload.id !== 'string' || !UUID.test(upload.id) || typeof upload.sha256 !== 'string' || !HASH.test(upload.sha256) || !positive(upload.size_bytes) || upload.size_bytes > maximum || !['video/mp4', 'video/quicktime', 'video/webm'].includes(value.source_mime_type) || !['h264-nvenc', 'hevc-nvenc'].includes(preset) || !Number.isInteger(width) || width < 64 || width > 3840 || width % 2 || typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0 || duration > 600 || Number(duration.toFixed(6)) !== duration) fail('INVALID_ARGUMENT', 'Invalid encode upload, MIME, preset, dimensions or duration.');
	return { version: 1, upload: { id: upload.id, sha256: upload.sha256, size_bytes: upload.size_bytes }, source_mime_type: value.source_mime_type, preset, width, duration_seconds: duration };
}
function encodeDigest(owner, manifest) { return hash(JSON.stringify({ version: 1, kind: 'encode', ownerHash: owner, manifest })); }
function copyManifest(manifest) { return { ...manifest, upload: { ...manifest.upload } }; }
async function regularFile(filename, maxBytes = 4096) {
	const stat = await fsp.lstat(filename);
	if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) fail('CORRUPT_STORE', 'Unexpected job storage entry.', 503);
}

class RenderJobStore {
	#recoveryCapability;
	static async open(options) {
		const store = new RenderJobStore(options);
		try { await store._initialize(); return store; } catch (error) { throw safeError(error); }
	}
	constructor(options = {}) {
		if (typeof options.root !== 'string' || !path.isAbsolute(options.root)) fail('INVALID_ARGUMENT', 'An absolute private job root is required.');
		this.root = path.resolve(options.root);
		this.limits = { maxKeys: options.maxKeys ?? 10000, maxPrincipalKeys: options.maxPrincipalKeys ?? 1000, maxActive: options.maxActive ?? 64, maxPrincipalActive: options.maxPrincipalActive ?? 8, ttlMs: options.ttlMs ?? 86400000 };
		if (!Object.values(this.limits).every(positive)) fail('INVALID_ARGUMENT', 'Job quotas and TTL must be positive safe integers.');
		if (options.now !== undefined && typeof options.now !== 'function') fail('INVALID_ARGUMENT', 'The job clock must be a function.');
		this.now = options.now || Date.now;
		if (options.recoveryCapability !== undefined && typeof options.recoveryCapability !== 'symbol') fail('INVALID_ARGUMENT', 'Recovery access requires a local Symbol capability.');
		this.#recoveryCapability = options.recoveryCapability;
		this.maxManifestUploadBytes = options.maxManifestUploadBytes ?? MAX_UPLOAD_BYTES;
		if (!positive(this.maxManifestUploadBytes) || this.maxManifestUploadBytes > MAX_UPLOAD_BYTES) fail('INVALID_ARGUMENT', 'Manifest upload limits must be between one byte and 32 GiB.');
		this.records = new Map(); this.keys = new Map(); this.queue = Promise.resolve(); this.pending = 0;
		this.closed = true; this.poisoned = false; this.lock = null;
	}
	_time() { const value = this.now(); if (!positive(value)) fail('INVALID_ARGUMENT', 'The job clock must return a positive safe integer.'); return value; }
	async _initialize() {
		await fsp.mkdir(this.root, { recursive: true, mode: 0o700 });
		const stat = await fsp.lstat(this.root);
		if (!stat.isDirectory() || stat.isSymbolicLink()) fail('INVALID_ARGUMENT', 'The job root must be a private directory.');
		try { this.lock = await fsp.open(path.join(this.root, '.owner-lock'), 'wx', 0o600); }
		catch (error) { if (error.code === 'EEXIST') fail('STORE_LOCKED', 'The job root is owned or requires operator crash recovery.', 503); throw error; }
		try {
			await this.lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: this._time() })); await this.lock.sync();
			let visited = 0;
			for await (const entry of await fsp.opendir(this.root)) {
				if (++visited > this.limits.maxKeys + 130) fail('LIMIT_EXCEEDED', 'The job root exceeds its entry limit.', 503);
				if (entry.name === '.owner-lock') continue;
				if (/^\.pending-[0-9a-f-]{36}$/.test(entry.name)) { await regularFile(path.join(this.root, entry.name)); await fsp.unlink(path.join(this.root, entry.name)); continue; }
				if (!entry.name.endsWith('.json') || !UUID.test(entry.name.slice(0, -5))) fail('CORRUPT_STORE', 'Unexpected job storage entry.', 503);
				const filename = path.join(this.root, entry.name); await regularFile(filename);
				let record;
				try { record = JSON.parse(await fsp.readFile(filename, 'utf8')); } catch (error) { fail('CORRUPT_STORE', 'Invalid job metadata.', 503); }
				this._validateRecord(record, entry.name.slice(0, -5));
				if (this.keys.has(indexKey(record))) fail('CORRUPT_STORE', 'Duplicate persistent idempotency identity.', 503);
				this.records.set(record.id, record); this.keys.set(indexKey(record), record.id);
			}
			this._checkLimits();
			for (const record of this.records.values()) {
				if (record.status === 'running' && !record.tombstone) await this._commit({ ...record, status: 'failed', errorCode: 'interrupted_execution', updatedAt: this._time(), revision: record.revision + 1 });
			}
			await this._expireAll(); this.closed = false;
		} catch (error) {
			await this.lock.close(); this.lock = null;
			await fsp.unlink(path.join(this.root, '.owner-lock')); throw error;
		}
	}
	_validateRecord(record, id) {
		const allowed = new Set(['version', 'id', 'principalHash', 'keyHash', 'requestDigest', 'status', 'createdAt', 'updatedAt', 'expiresAt', 'revision', 'tombstone', 'errorCode', ...(record && record.version === 2 ? ['originHash', 'ownerHash', 'manifest'] : [])]);
		if (!record || typeof record !== 'object' || Array.isArray(record) || Object.keys(record).some((key) => !allowed.has(key)) || ![1, 2].includes(record.version) || record.id !== id || !STATES.has(record.status) || !['principalHash', 'keyHash', 'requestDigest'].every((key) => typeof record[key] === 'string' && HASH.test(record[key])) || ![record.createdAt, record.updatedAt, record.expiresAt, record.revision].every(positive) || record.updatedAt < record.createdAt || record.expiresAt < record.createdAt || typeof record.tombstone !== 'boolean' || (record.tombstone && !TERMINAL.has(record.status)) || (record.errorCode !== undefined && !Object.hasOwn(ERRORS, record.errorCode))) fail('CORRUPT_STORE', 'Invalid job metadata.', 503);
		if (record.version === 2) {
			if (!['originHash', 'ownerHash'].every((key) => typeof record[key] === 'string' && HASH.test(record[key])) || record.ownerHash !== ownerHash(record.principalHash, record.originHash) || (record.tombstone && record.manifest !== undefined)) fail('CORRUPT_STORE', 'Invalid encode owner or tombstone metadata.', 503);
			if (!record.tombstone) {
				let manifest;
				try { manifest = normalizeEncodeManifest(record.manifest, this.maxManifestUploadBytes); } catch (error) { fail('CORRUPT_STORE', 'Invalid persisted encode manifest.', 503); }
				if (JSON.stringify(manifest) !== JSON.stringify(record.manifest) || record.requestDigest !== encodeDigest(record.ownerHash, manifest)) fail('CORRUPT_STORE', 'The encode manifest does not match its immutable request digest.', 503);
			}
		}
	}
	_checkLimits(extra) {
		const records = [...this.records.values(), ...(extra ? [extra] : [])];
		if (records.length > this.limits.maxKeys) fail('LIMIT_EXCEEDED', 'Persistent idempotency capacity is exhausted.', 429);
		let active = 0; const owners = new Map();
		for (const record of records) {
			const owner = owners.get(record.principalHash) || { keys: 0, active: 0 }; owner.keys++;
			if (!TERMINAL.has(record.status)) { active++; owner.active++; }
			owners.set(record.principalHash, owner);
			if (active > this.limits.maxActive || owner.keys > this.limits.maxPrincipalKeys || owner.active > this.limits.maxPrincipalActive) fail('LIMIT_EXCEEDED', 'Job or persistent idempotency quota is exhausted.', 429);
		}
	}
	_enqueue(work, allowPoisoned = false) {
		if (this.pending >= 128) return Promise.reject(Object.assign(new Error('The job storage queue is full.'), { code: 'STORE_BUSY', statusCode: 503 }));
		this.pending++;
		const result = this.queue.then(async () => {
			if (this.closed) fail('STORE_CLOSED', 'Job storage is closed.', 503);
			if (this.poisoned && !allowPoisoned) fail('STORE_NEEDS_RECOVERY', 'Job storage requires operator-supervised recovery.', 503);
			try { return await work(); } catch (error) { throw safeError(error); }
		});
		this.queue = result.then(() => { this.pending--; }, () => { this.pending--; }); return result;
	}
	async _commit(record) {
		const temporary = path.join(this.root, `.pending-${crypto.randomUUID()}`); let handle;
		try {
			this._validateRecord(record, record.id);
			handle = await fsp.open(temporary, 'wx', 0o600); await handle.writeFile(JSON.stringify(record)); await handle.sync(); await handle.close(); handle = null;
			await fsp.rename(temporary, path.join(this.root, `${record.id}.json`));
			// Directory syncing is supported on POSIX. Windows lacks a portable Node
			// equivalent; this is not a cross-filesystem power-loss guarantee.
			if (process.platform !== 'win32') { const directory = await fsp.open(this.root, 'r'); try { await directory.sync(); } finally { await directory.close(); } }
			this.records.set(record.id, record); this.keys.set(indexKey(record), record.id);
		} catch (error) { this.poisoned = true; throw error; }
		finally { if (handle) await handle.close().catch(() => {}); await fsp.rm(temporary, { force: true }).catch(() => {}); }
	}
	_record({ principal, id, origin }) {
		const owner = principalHash(principal); const record = typeof id === 'string' && UUID.test(id) ? this.records.get(id) : null;
		if (!record || record.principalHash !== owner) fail('NOT_FOUND', 'Job not found.', 404);
		if (record.version === 2) {
			let candidate; try { candidate = originHash(origin); } catch (error) { fail('NOT_FOUND', 'Job not found.', 404); }
			if (candidate !== record.originHash) fail('NOT_FOUND', 'Job not found.', 404);
		}
		return record;
	}
	_snapshot(record) {
		return { id: record.id, status: record.status, createdAt: record.createdAt, updatedAt: record.updatedAt, expiresAt: record.expiresAt, revision: record.revision, expired: record.tombstone, ttlElapsed: record.expiresAt <= this._time(), ...(!record.tombstone && record.errorCode ? { error: { code: record.errorCode, message: ERRORS[record.errorCode] } } : {}) };
	}
	async _expire(record) {
		if (record.tombstone || record.status === 'running' || record.expiresAt > this._time()) return record;
		const expired = { ...record, status: record.status === 'queued' ? 'cancelled' : record.status, tombstone: true, updatedAt: this._time(), revision: record.revision + 1 };
		delete expired.errorCode; delete expired.manifest; await this._commit(expired); return expired;
	}
	async _expireAll() { for (const record of this.records.values()) await this._expire(record); }
	create({ principal, idempotencyKey, requestDigest }) {
		return this._enqueue(async () => {
			const owner = identity(principal, idempotencyKey);
			if (typeof requestDigest !== 'string' || !HASH.test(requestDigest)) fail('INVALID_ARGUMENT', 'A lowercase SHA-256 request digest is required.');
			const existingId = this.keys.get(indexKey(owner));
			if (existingId) {
				const record = this.records.get(existingId);
				if (record.version !== 1 || record.requestDigest !== requestDigest) fail('IDEMPOTENCY_CONFLICT', 'The idempotency key is already bound to another request.', 409);
				return { created: false, job: this._snapshot(await this._expire(record)) };
			}
			await this._expireAll(); const now = this._time();
			if (!positive(now + this.limits.ttlMs)) fail('INVALID_ARGUMENT', 'The TTL exceeds supported timestamps.');
			const record = { version: 1, id: crypto.randomUUID(), ...owner, requestDigest, status: 'queued', createdAt: now, updatedAt: now, expiresAt: now + this.limits.ttlMs, revision: 1, tombstone: false };
			this._checkLimits(record); await this._commit(record); return { created: true, job: this._snapshot(record) };
		});
	}
	createEncode(request) {
		return this._enqueue(async () => {
			if (!objectWithFields(request, ['principal', 'origin', 'idempotencyKey', 'manifest'])) fail('INVALID_ARGUMENT', 'Unsupported encode job fields.');
			const owner = identity(request.principal, request.idempotencyKey);
			const origin = originHash(request.origin); const derivedOwner = ownerHash(owner.principalHash, origin);
			const manifest = normalizeEncodeManifest(request.manifest, this.maxManifestUploadBytes);
			const requestDigest = encodeDigest(derivedOwner, manifest);
			const existingId = this.keys.get(indexKey(owner));
			if (existingId) {
				const record = this.records.get(existingId);
				if (record.version === 2 && record.originHash !== origin) fail('NOT_FOUND', 'Job not found.', 404);
				if (record.version !== 2 || record.requestDigest !== requestDigest) fail('IDEMPOTENCY_CONFLICT', 'The idempotency key is already bound to another request.', 409);
				return { created: false, job: this._snapshot(await this._expire(record)) };
			}
			await this._expireAll(); const now = this._time();
			if (!positive(now + this.limits.ttlMs)) fail('INVALID_ARGUMENT', 'The TTL exceeds supported timestamps.');
			const record = { version: 2, id: crypto.randomUUID(), ...owner, originHash: origin, ownerHash: derivedOwner, manifest, requestDigest, status: 'queued', createdAt: now, updatedAt: now, expiresAt: now + this.limits.ttlMs, revision: 1, tombstone: false };
			this._checkLimits(record); await this._commit(record); return { created: true, job: this._snapshot(record) };
		});
	}
	getEncode(request) {
		return this._enqueue(async () => {
			const record = await this._expire(this._record(request));
			if (record.version !== 2) fail('NOT_FOUND', 'Encode job not found.', 404);
			return { job: this._snapshot(record), manifest: record.manifest ? copyManifest(record.manifest) : null };
		});
	}
	listQueuedForRecovery(request = {}) {
		return this._enqueue(async () => {
			if (!this.#recoveryCapability || request.capability !== this.#recoveryCapability) fail('NOT_FOUND', 'Recovery access is unavailable.', 404);
			const limit = request.limit ?? 32; const afterId = request.afterId ?? '';
			if (!Number.isInteger(limit) || limit < 1 || limit > 64 || (afterId !== '' && (typeof afterId !== 'string' || !UUID.test(afterId)))) fail('INVALID_ARGUMENT', 'Recovery pages require a limit from 1 to 64 and a UUID cursor.');
			await this._expireAll();
			const candidates = [...this.records.values()].filter((record) => record.version === 2 && record.status === 'queued' && !record.tombstone && record.id > afterId).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
			const page = candidates.slice(0, limit);
			return { jobs: page.map((record) => ({ job: this._snapshot(record), manifest: copyManifest(record.manifest), owner: { principalHash: record.principalHash, originHash: record.originHash, ownerHash: record.ownerHash } })), nextCursor: candidates.length > page.length ? page[page.length - 1].id : null };
		});
	}
	get(request) { return this._enqueue(async () => this._snapshot(await this._expire(this._record(request)))); }
	start(request) {
		return this._enqueue(async () => {
			const record = await this._expire(this._record(request));
			if (record.tombstone) fail('JOB_EXPIRED', 'The job has expired; its idempotency key remains reserved.', 410);
			if (record.status !== 'queued') fail('JOB_STATE_CONFLICT', 'Only a queued job can start.', 409);
			const next = { ...record, status: 'running', updatedAt: this._time(), revision: record.revision + 1 }; await this._commit(next); return this._snapshot(next);
		});
	}
	finish(request) {
		return this._enqueue(async () => {
			const record = this._record(request);
			if (record.tombstone) fail('JOB_EXPIRED', 'The job has expired.', 410);
			if (record.status !== 'running' || !TERMINAL.has(request.status)) fail('JOB_STATE_CONFLICT', 'Only a running job can finish with a terminal state.', 409);
			const next = { ...record, status: request.status, updatedAt: this._time(), revision: record.revision + 1 };
			if (request.status === 'failed') next.errorCode = Object.hasOwn(ERRORS, request.errorCode) ? request.errorCode : 'execution_failed';
			if (request.status === 'cancelled') next.errorCode = 'cancelled';
			await this._commit(next); return this._snapshot(await this._expire(next));
		});
	}
	cancel(request) {
		return this._enqueue(async () => {
			const record = await this._expire(this._record(request));
			if (record.tombstone) fail('JOB_EXPIRED', 'The job has expired.', 410);
			if (record.status !== 'queued') fail('JOB_STATE_CONFLICT', 'Running jobs must stop before finish(cancelled); only queued jobs can be cancelled immediately.', 409);
			const next = { ...record, status: 'cancelled', errorCode: 'cancelled', updatedAt: this._time(), revision: record.revision + 1 }; await this._commit(next); return this._snapshot(next);
		});
	}
	cleanup() { return this._enqueue(async () => { await this._expireAll(); return { tombstones: [...this.records.values()].filter((record) => record.tombstone).length }; }); }
	close() {
		return this._enqueue(async () => {
			if ([...this.records.values()].some((record) => record.status === 'running')) fail('ACTIVE_JOBS', 'Stop and finish running workers before closing the job store.', 409);
			this.closed = true; await this.lock.close(); this.lock = null; await fsp.unlink(path.join(this.root, '.owner-lock'));
		}, true);
	}
}

module.exports = { RenderJobStore };

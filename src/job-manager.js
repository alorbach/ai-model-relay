'use strict';

const fs = require('fs');
const { readImageDimensions } = require('./image-dimensions');

function clampMaxConcurrent(value) {
	const parsed = Number.parseInt(String(value || ''), 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 2;
}

const DEFAULT_RECENT_RETENTION_MS = 15 * 60 * 1000;
const DEFAULT_MAX_RECENT = 50;
const DEFAULT_MAX_ARTIFACT_BYTES = 256 * 1024 * 1024;
const DEFAULT_CANCEL_GRACE_MS = 5000;

function logObserverFailure() {
	// Observer errors can contain job data or credentials. Log only a fixed
	// diagnostic; trusted local wiring may use onChangeError for more detail.
	try { console.warn('JobManager change observer failed.'); } catch {}
}

function clampPositiveInt(value, fallback) {
	const parsed = Number.parseInt(String(value || ''), 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function shortRequestId(value) {
	const text = String(value || '').trim();
	return text.length > 18 ? `${text.slice(0, 8)}...${text.slice(-6)}` : text;
}

function normalizeDiagnosticText(value) {
	return String(value || '')
		.replace(/\u00e2\u0080\u0098/g, "'")
		.replace(/\u00e2\u0080\u0099/g, "'")
		.replace(/\u00e2\u0080\u009c/g, '"')
		.replace(/\u00e2\u0080\u009d/g, '"')
		.replace(/\u00e2\u0080\u0093/g, '-')
		.replace(/\u00e2\u0080\u0094/g, '-')
		.replace(/\u00e2\u0080\u00a6/g, '...')
		.replace(/\u00c2\u00a0/g, ' ')
		.replace(/\u00c2/g, '');
}

function safeJobMetadata(value, maxLength = 120) {
	return normalizeDiagnosticText(value).replace(/[\r\n]+/g, ' ').trim().slice(0, maxLength);
}

function imageConcurrencyKey(job) {
	const provider = safeJobMetadata(job && job.provider, 120).toLowerCase();
	if (provider) return `provider:${provider}`;
	return `model:${safeJobMetadata(job && job.model, 160).toLowerCase()}`;
}

function usesLocalGpu(job) {
	// ASR chooses/re-probes its device after dequeue from current settings and
	// free VRAM. A cached CPU choice (or CPU fallback) is not a CPU-only execution
	// contract, so reserve the slot for its entire run, including CPU fallback.
	return job.resource === 'gpu' || ['local-upscale', 'local-image', 'local-asr', 'local-encode'].includes(job.provider);
}

function jobMatchesOrigin(job, origin) {
	const expected = String(origin || '').trim();
	if (!expected) return true;
	const owner = String(job && job.origin || '').trim();
	return !!owner && owner === expected;
}

function extractRuntimeMetadata(text) {
	const source = String(text || '');
	const workflowMatch = source.match(/\b(?:using|use)\s+(?:the\s+)?([a-z0-9][a-z0-9 _-]{1,80}?)\s+workflow\b/i);
	const skills = [];
	const skillPattern = /[\\/]skills[\\/](?:\.system[\\/])?([^\\/]+)[\\/]SKILL\.md/ig;
	let match;
	const pathSource = source.replace(/\\\\/g, '\\');
	while ((match = skillPattern.exec(pathSource))) {
		const skill = safeJobMetadata(match[1], 80);
		if (skill && !skills.includes(skill)) skills.push(skill);
	}
	return { workflow: workflowMatch ? safeJobMetadata(workflowMatch[1], 100) : '', skills };
}

function truncateOutput(value, maxLength = 12000) {
	const text = normalizeDiagnosticText(value).trim();
	if (text.length <= maxLength) {
		return text;
	}
	return `${text.slice(0, 6000)}\n\n...[truncated ${text.length - maxLength} chars]...\n\n${text.slice(-6000)}`;
}

function redactSessionInput(value) {
	return String(value || '').replace(/\b(authorization|bearer|token|api[_ -]?key)(?:\s*[:=]\s*|\s+)(?:bearer\s+)?[^\s,;]+/ig, '$1: <redacted>');
}

function stripJobDiagnostics(job) {
	if (!job || typeof job !== 'object') {
		return job;
	}
	const { session_input, session_output, debug_logs, artifacts, ...safe } = job;
	return safe;
}

function publicJobsSnapshot(snapshot) {
	if (!snapshot || typeof snapshot !== 'object') {
		return snapshot;
	}
	return {
		...snapshot,
		active: Array.isArray(snapshot.active) ? snapshot.active.map(stripJobDiagnostics) : [],
		queued: Array.isArray(snapshot.queued) ? snapshot.queued.map(stripJobDiagnostics) : [],
		recent: Array.isArray(snapshot.recent) ? snapshot.recent.map(stripJobDiagnostics) : [],
	};
}

function artifactWithDimensions(mimeType, bytes) {
	const artifact = { mime_type: mimeType, bytes };
	if (/^image\//.test(mimeType)) {
		const dimensions = readImageDimensions(bytes);
		if (dimensions && dimensions.width > 0 && dimensions.height > 0) {
			artifact.width = dimensions.width;
			artifact.height = dimensions.height;
		}
	}
	return artifact;
}

function collectMediaArtifacts(result) {
	const localArtifact = result && result.artifact && typeof result.artifact === 'object' ? result.artifact : null;
	const localBytes = localArtifact && Buffer.isBuffer(localArtifact.bytes) ? localArtifact.bytes : null;
	const localMime = String(localArtifact && localArtifact.mime_type || '').toLowerCase();
	const localArtifacts = localBytes && localBytes.length && localBytes.length <= 64 * 1024 * 1024 && ['image/png', 'image/jpeg', 'image/webp', 'video/mp4'].includes(localMime)
		? [artifactWithDimensions(localMime, localBytes)]
		: [];
	const response = result && result.response && typeof result.response === 'object' ? result.response : {};
	const data = Array.isArray(response.data) ? response.data : [];
	const artifacts = [];
	for (const item of data.slice(0, 10)) {
		const encoded = String(item && item.b64_json || '').replace(/\s/g, '');
		if (!encoded) continue;
		const mimeType = String(item.mime_type || 'image/png').toLowerCase();
		if (!['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)) continue;
		const bytes = Buffer.from(encoded, 'base64');
		if (!bytes.length || bytes.length > 20 * 1024 * 1024) continue;
		artifacts.push(artifactWithDimensions(mimeType, bytes));
	}
	const videoEncoded = String(response.b64_video || '').replace(/\s/g, '');
	if (videoEncoded) {
		const mimeType = String(response.mime_type || 'video/mp4').toLowerCase();
		if (['video/mp4', 'video/webm', 'video/quicktime'].includes(mimeType)) {
			const bytes = Buffer.from(videoEncoded, 'base64');
			if (bytes.length && bytes.length <= 100 * 1024 * 1024) artifacts.push({ mime_type: mimeType, bytes });
		}
	}
	return [...localArtifacts, ...artifacts];
}

function collectSessionOutput(failure) {
	const details = failure && failure.details && typeof failure.details === 'object' ? failure.details : {};
	const sections = [];
	for (const key of ['error', 'stderr', 'stdout', 'response_text', 'generated_images_dir']) {
		const value = details[key];
		if (value) {
			sections.push(`${key.toUpperCase()}:\n${normalizeDiagnosticText(value).trim()}`);
		}
	}
	if (!sections.length && failure && failure.error && failure.error.message) {
		sections.push(`ERROR:\n${normalizeDiagnosticText(failure.error.message).trim()}`);
	}
	return truncateOutput(sections.join('\n\n'));
}

function readTextFile(filePath) {
	try {
		return fs.readFileSync(filePath, 'utf8');
	} catch (error) {
		return '';
	}
}

function collectDebugLogDirs(result) {
	const details = result && result.details && typeof result.details === 'object' ? result.details : {};
	const response = result && result.response && typeof result.response === 'object' ? result.response : {};
	const providerDetails = response.provider_details && typeof response.provider_details === 'object' ? response.provider_details : {};
	const values = [
		details.debug_log_dir,
		providerDetails.debug_log_dir,
		...(Array.isArray(details.debug_log_dirs) ? details.debug_log_dirs : []),
		...(Array.isArray(providerDetails.debug_log_dirs) ? providerDetails.debug_log_dirs : []),
	];
	return Array.from(new Set(values.map((value) => String(value || '').trim()).filter(Boolean)));
}

function collectDebugLogs(result) {
	return collectDebugLogDirs(result).map((dir) => ({
		dir,
		prompt: readTextFile(`${dir}/prompt.txt`),
		output: readTextFile(`${dir}/output.txt`),
		stdout: readTextFile(`${dir}/stdout.txt`),
		stderr: readTextFile(`${dir}/stderr.txt`),
	})).filter((entry) => entry.prompt || entry.output || entry.stdout || entry.stderr);
}

class JobManager {
	#quarantineReleaseCapability;
	constructor(options = {}) {
		if (options.quarantineReleaseCapability !== undefined && typeof options.quarantineReleaseCapability !== 'symbol') throw new TypeError('Quarantine release requires a local Symbol capability.');
		this.#quarantineReleaseCapability = options.quarantineReleaseCapability;
		this.maxConcurrent = clampMaxConcurrent(options.maxConcurrent);
		this.retentionMs = clampPositiveInt(options.retentionMs, DEFAULT_RECENT_RETENTION_MS);
		this.maxRecent = clampPositiveInt(options.maxRecent, DEFAULT_MAX_RECENT);
		this.maxArtifactBytes = clampPositiveInt(options.maxArtifactBytes, DEFAULT_MAX_ARTIFACT_BYTES);
		this.cancelGraceMs = clampPositiveInt(options.cancelGraceMs, DEFAULT_CANCEL_GRACE_MS);
		this.now = typeof options.now === 'function' ? options.now : () => Date.now();
		this.onChange = typeof options.onChange === 'function' ? options.onChange : () => {};
		this.onChangeError = typeof options.onChangeError === 'function' ? options.onChangeError : logObserverFailure;
		this.running = new Map();
		this.stopping = false;
		this.queue = [];
		this.recent = [];
		this.artifacts = new Map();
		this.nextId = 1;
	}

	setMaxConcurrent(value) {
		this.maxConcurrent = clampMaxConcurrent(value);
		this.drain();
		this.emitChange();
	}

	run(meta, runner) {
		// Legacy runners without termination evidence keep their existing contract.
		// An explicit negative termination result is never treated as completion.
		try { return this._enqueue(meta, runner, false).promise; }
		catch (error) { return Promise.reject(error); }
	}

	/** Internal coordinator API. Explicit GPU termination evidence is mandatory. */
	enqueue(meta, runner) { return this._enqueue(meta, runner, true); }

	_enqueue(meta, runner, strictGpu) {
		if (this.stopping) throw new Error('Relay is shutting down.');
		if (typeof runner !== 'function') {
			throw new TypeError('A job runner function is required.');
		}
		if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new TypeError('Job metadata is required.');
		const ownerHash = meta.ownerHash === undefined ? '' : meta.ownerHash;
		if (typeof ownerHash !== 'string' || (ownerHash && !/^[0-9a-f]{64}$/.test(ownerHash))) throw new TypeError('Owner binding must be a lowercase SHA-256 identity.');
		if (ownerHash) {
			let origin;
			try { origin = new URL(meta.origin); } catch (error) { throw new TypeError('Owner-bound jobs require a canonical origin.'); }
			if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== meta.origin) throw new TypeError('Owner-bound jobs require a canonical origin.');
		}
		const now = this.now();
		const job = {
			id: this.nextId++,
			requestId: String(meta.requestId || ''),
			origin: String(meta.origin || '').trim(),
			ownerHash,
			allowOwnerRunningCancel: meta.allowOwnerRunningCancel === true,
			type: String(meta.type || 'job'),
			model: String(meta.model || ''),
			provider: safeJobMetadata(meta.provider),
			providerLabel: safeJobMetadata(meta.providerLabel),
			resource: String(meta.resource || ''),
			workflow: safeJobMetadata(meta.workflow),
			skills: Array.from(new Set((Array.isArray(meta.skills) ? meta.skills : []).map((skill) => safeJobMetadata(skill, 80)).filter(Boolean))),
			status: 'queued',
			createdAt: now,
			startedAt: 0,
			finishedAt: 0,
			lastOutputEmitAt: 0,
			sessionOutput: '',
			sessionInput: '',
			abortController: new AbortController(),
			cancelled: false,
			finished: false,
			runner,
		};
		job.requireTerminationConfirmation = usesLocalGpu(job) && (strictGpu || meta.requireTerminationConfirmation === true);

		const promise = new Promise((resolve, reject) => {
			job.resolve = resolve;
			job.reject = reject;
		});
		job.completion = promise;
		this.queue.push(job);
		this.emitChange();
		this.drain();
		return { id: job.id, promise };
	}

	canStart(job) {
		if (this.running.size >= this.maxConcurrent) {
			return false;
		}
		if (usesLocalGpu(job) && Array.from(this.running.values()).some(usesLocalGpu)) return false;
		if (job.type === 'upscale') {
			/* One CUDA upscale job per Relay/GPU. Other CPU/API work may continue. */
			return !Array.from(this.running.values()).some((runningJob) => runningJob.type === 'upscale' && imageConcurrencyKey(runningJob) === imageConcurrencyKey(job));
		}
		if (job.type !== 'images') return true;
		const key = imageConcurrencyKey(job);
		return !Array.from(this.running.values()).some((runningJob) => runningJob.type === 'images' && imageConcurrencyKey(runningJob) === key);
	}

	drain() {
		if (this.stopping) return;
		let started = false;
		do {
			started = false;
			const index = this.queue.findIndex((job) => this.canStart(job));
			if (index === -1) {
				break;
			}
			const [job] = this.queue.splice(index, 1);
			this.start(job);
			started = true;
		} while (started);
	}

	async stopGpuWork() {
		this.stopping = true;
		// Finishing one job normally starts the next. Close admission before
		// cancelling queued work or signalling any of the running workers.
		for (const job of [...this.queue]) this.cancel(job.id, job);
		const active = [...this.running.values()].filter(usesLocalGpu);
		for (const job of active) this.cancel(job.id, job);
		await Promise.allSettled(active.map(job => job.completion));
		if ([...this.running.values()].some(usesLocalGpu)) throw new Error('GPU worker termination could not be confirmed.');
	}

	start(job) {
		job.status = 'running';
		job.startedAt = this.now();
		this.running.set(job.id, job);
		this.emitChange();

		Promise.resolve()
			.then(() => {
				// The manager never needs the closure again once it starts. In
				// particular, quarantine must not retain captured upload buffers.
				let runner = job.runner;
				job.runner = null;
				if (job.cancelled || job.finished) return { success: false, category: 'cancelled', code: 'local_job_cancelled', message: 'The job was cancelled before its runner started.', termination_confirmed: true };
				try { return runner({
				jobId: job.id,
				requestId: job.requestId,
				type: job.type,
				model: job.model,
				signal: job.abortController.signal,
				appendSessionInput: (stream, chunk) => this.appendSessionInput(job, stream, chunk),
				appendSessionOutput: (stream, chunk) => this.appendSessionOutput(job, stream, chunk),
				setProgress: (value) => {
					if (job.finished || !Number.isFinite(value)) return;
					const progress = Math.max(0, Math.min(100, Math.floor(value)));
					if (progress === job.progress) return;
					job.progress = progress;
					this.emitChange();
				},
				}); } finally { runner = null; }
			})
			.then((result) => {
				if (job.finished) return;
				if (this._requiresQuarantine(job, result)) { this._quarantine(job); return; }
				if (job.cancelled) {
					const cancelled = result && result.category === 'cancelled'
						? { ...result, success: false }
						: { success: false, category: 'cancelled', code: 'local_job_cancelled', message: 'The local Relay job was cancelled; source bytes were preserved.', ...(result && result.termination_confirmed === true ? { termination_confirmed: true } : {}) };
					this.finish(job, 'cancelled', cancelled);
					job.resolve(cancelled);
					return;
				}
				this.finish(job, result && result.success === false ? 'failed' : 'completed', result);
				job.resolve(result);
			})
			.catch((error) => {
				if (job.finished) return;
				if (this._requiresQuarantine(job, error)) { this._quarantine(job); return; }
				if (job.cancelled) {
					const result = { success: false, category: 'cancelled', code: 'local_job_cancelled', message: 'The local Relay job was cancelled; source bytes were preserved.', ...(error && error.termination_confirmed === true ? { termination_confirmed: true } : {}) };
					this.finish(job, 'cancelled', result);
					job.resolve(result);
					return;
				}
				this.finish(job, 'failed', error);
				job.reject(error);
			});
	}

	_requiresQuarantine(job, result) {
		return usesLocalGpu(job) && ((result && result.termination_confirmed === false) || (job.requireTerminationConfirmation && (!result || result.termination_confirmed !== true)));
	}

	_quarantine(job) {
		// Resolving the coordinator's promise does NOT release the resource slot.
		// This state is in-memory only: the coordinator must persist quarantine and
		// block startup after a crash until all prior worker exits are established.
		if (job.cancelTimer) { clearTimeout(job.cancelTimer); job.cancelTimer = null; }
		job.runner = null;
		job.quarantined = true;
		job.status = 'quarantined';
		job.errorMessage = 'Worker termination is unconfirmed; the GPU reservation requires supervised recovery.';
		this.emitChange();
		job.resolve({ success: false, category: 'quarantine', code: 'local_gpu_termination_unconfirmed', message: job.errorMessage, termination_confirmed: false, quarantined: true });
	}

	/** Trusted recovery only, NEVER map caller-supplied booleans to this API.
	 * The capability holder must independently establish every worker's exit.
	 * Returning true here is an operator assertion, not OS-level verification. */
	releaseQuarantine(jobId, evidence = {}) {
		if (!this._recoveryAuthorized(evidence)) return false;
		const job = this.running.get(Number(jobId));
		if (!job || !job.quarantined) return false;
		job.quarantined = false;
		this.finish(job, job.cancelled ? 'cancelled' : 'failed', { success: false, category: job.cancelled ? 'cancelled' : 'runtime', code: 'local_gpu_quarantine_released', message: 'Worker termination was confirmed during supervised recovery.', termination_confirmed: true });
		return true;
	}

	_recoveryAuthorized(evidence) {
		return !!this.#quarantineReleaseCapability && !!evidence && evidence.capability === this.#quarantineReleaseCapability && evidence.terminationConfirmed === true;
	}

	/** Same supervised evidence contract as releaseQuarantine(). Use only when
	 * a cancelled GPU worker is proven dead but its JS runner never settles.
	 * A timeout or an AbortSignal alone is never proof of worker termination. */
	recoverCancelledJob(jobId, evidence = {}) {
		if (!this._recoveryAuthorized(evidence)) return false;
		const job = this.running.get(Number(jobId));
		if (!job || job.finished || job.quarantined || job.status !== 'cancelling' || !job.cancelled || !usesLocalGpu(job)) return false;
		const result = { success: false, category: 'cancelled', code: 'local_gpu_cancel_recovered', message: 'Worker termination was confirmed during supervised cancellation recovery.', termination_confirmed: true };
		this.finish(job, 'cancelled', result);
		job.resolve(result);
		return true;
	}

	_cancelOwnerMatches(job, owner) {
		return !job.ownerHash || !!owner && owner.ownerHash === job.ownerHash && owner.origin === job.origin;
	}

	/** Id-bound cancellation; caller authenticates and derives this owner first. */
	cancelOwned(jobId, owner = {}) {
		const numericId = Number(jobId);
		const job = this.running.get(numericId) || this.queue.find((entry) => entry.id === numericId);
		if (!job || !job.ownerHash || !this._cancelOwnerMatches(job, owner)) return false;
		return this.cancel(numericId, owner);
	}

	/** Cancel one unambiguous active job in the caller's authenticated scope. */
	cancelOwnedByRequestId(requestId, owner, type, provider) {
		if (!requestId || !owner?.ownerHash || !type || !provider) return '';
		const matches = [...this.queue, ...this.running.values()].filter((job) => job.ownerHash &&
			job.requestId === requestId && job.type === type && job.provider === provider && this._cancelOwnerMatches(job, owner));
		if (matches.length !== 1) return '';
		const [job] = matches;
		if (job.status === 'cancelling' && job.allowOwnerRunningCancel) return 'cancelling';
		if (job.status === 'running') {
			if (!job.allowOwnerRunningCancel) return 'running_cancel_unavailable';
			// An HTTP abort must never free the CUDA slot without positive teardown evidence.
			if (usesLocalGpu(job)) job.requireTerminationConfirmation = true;
		}
		return this.cancelOwned(job.id, owner) ? job.status : '';
	}

	/** Cancel by Relay-local id without exposing artifacts or source bytes. */
	cancel(jobId, owner) {
		const numericId = Number(jobId);
		const queuedIndex = this.queue.findIndex((job) => job.id === numericId);
		if (queuedIndex >= 0) {
			if (!this._cancelOwnerMatches(this.queue[queuedIndex], owner)) return false;
			const [job] = this.queue.splice(queuedIndex, 1);
			job.cancelled = true;
			job.abortController.abort();
			const result = { success: false, category: 'cancelled', code: 'local_job_cancelled', message: 'The local Relay job was cancelled before CUDA execution; source bytes were preserved.', termination_confirmed: true };
			this.finish(job, 'cancelled', result);
			job.resolve(result);
			return true;
		}
		const job = this.running.get(numericId);
		if (!job || job.cancelled || job.quarantined || !this._cancelOwnerMatches(job, owner)) return false;
		job.cancelled = true;
		job.status = 'cancelling';
		job.abortController.abort();
		// Releasing a CUDA slot before its runner exits can overlap live GPU work.
		// A stuck GPU runner deliberately keeps the slot until process completion.
		if (usesLocalGpu(job)) { this.emitChange(); return true; }
		if (job.cancelTimer) clearTimeout(job.cancelTimer);
		job.cancelTimer = setTimeout(() => {
			if (job.finished || !this.running.has(job.id)) return;
			const result = { success: false, category: 'cancelled', code: 'local_job_cancelled', message: 'The local Relay job was cancelled; source bytes were preserved.' };
			this.finish(job, 'cancelled', result);
			job.resolve(result);
		}, this.cancelGraceMs);
		this.emitChange();
		return true;
	}

	cancelByRequestId(requestId, type = '', origin = '', provider = '') {
		const value = String(requestId || '').trim();
		const expectedType = String(type || '').trim();
		const expectedProvider = String(provider || '').trim();
		if (!value) return false;
		const matches = (job) => !job.ownerHash && job.requestId === value && (!expectedType || job.type === expectedType) && (!expectedProvider || job.provider === expectedProvider) && jobMatchesOrigin(job, origin);
		const queued = this.queue.find(matches);
		const running = Array.from(this.running.values()).find(matches);
		return this.cancel((queued || running || {}).id);
	}

	appendSessionOutput(job, stream, chunk) {
		const text = normalizeDiagnosticText(chunk).trim();
		if (!text) {
			return;
		}
		const label = String(stream || 'output').toUpperCase();
		const runtimeMetadata = extractRuntimeMetadata(text);
		if (runtimeMetadata.workflow) job.workflow = runtimeMetadata.workflow;
		for (const skill of runtimeMetadata.skills) {
			if (!job.skills.includes(skill)) job.skills.push(skill);
		}
		const next = job.sessionOutput
			? `${job.sessionOutput}\n\n${label}:\n${text}`
			: `${label}:\n${text}`;
		job.sessionOutput = truncateOutput(next);
		const now = this.now();
		if (!job.lastOutputEmitAt || now - job.lastOutputEmitAt >= 500) {
			job.lastOutputEmitAt = now;
			this.emitChange();
		}
	}

	appendSessionInput(job, stream, chunk) {
		const text = redactSessionInput(normalizeDiagnosticText(chunk)).trim();
		if (!text) return;
		const label = String(stream || 'stdin').toUpperCase();
		const next = job.sessionInput ? `${job.sessionInput}\n\n${label}:\n${text}` : `${label}:\n${text}`;
		job.sessionInput = truncateOutput(next);
		this.emitChange();
	}

	finish(job, status, failure) {
		if (!job || job.finished || job.quarantined) return;
		job.runner = null;
		job.finished = true;
		if (job.cancelTimer) {
			clearTimeout(job.cancelTimer);
			job.cancelTimer = null;
		}
		this.running.delete(job.id);
		job.status = status;
		job.finishedAt = this.now();
		job.errorMessage = failure && failure.message ? String(failure.message) : '';
		const providerDetails = failure && failure.response && failure.response.provider_details && typeof failure.response.provider_details === 'object' ? failure.response.provider_details : {};
		if (providerDetails.provider) job.provider = safeJobMetadata(providerDetails.provider);
		if (providerDetails.imagine_tool) job.workflow = `Grok Imagine: ${safeJobMetadata(providerDetails.imagine_tool, 80)}`;
		else if (providerDetails.operation) job.workflow = safeJobMetadata(providerDetails.operation, 100);
		if (!job.errorMessage && failure && failure.error && failure.error.message) {
			job.errorMessage = String(failure.error.message);
		}
		if (status === 'failed') {
			const finalOutput = collectSessionOutput(failure);
			if (finalOutput && !job.sessionOutput.includes(finalOutput)) {
				job.sessionOutput = truncateOutput(job.sessionOutput ? `${job.sessionOutput}\n\n${finalOutput}` : finalOutput);
			}
		}
		const artifacts = status === 'completed' ? collectMediaArtifacts(failure) : [];
		if (artifacts.length) {
			this.artifacts.set(String(job.id), artifacts);
			job.artifacts = artifacts.map((artifact, index) => ({
				index,
				mime_type: artifact.mime_type,
				size_bytes: artifact.bytes.length,
				...(artifact.width && artifact.height ? { width: artifact.width, height: artifact.height } : {}),
				url: `/v1/status/jobs/${job.id}/artifacts/${index}`,
			}));
		}
		this.recent.unshift({
			id: job.id,
			requestId: job.requestId,
			origin: job.origin,
			type: job.type,
			model: job.model,
			provider: job.provider,
			providerLabel: job.providerLabel,
			workflow: job.workflow,
			skills: job.skills,
			status: job.status,
			createdAt: job.createdAt,
			startedAt: job.startedAt,
			finishedAt: job.finishedAt,
			errorMessage: job.errorMessage,
			sessionOutput: job.sessionOutput,
			sessionInput: job.sessionInput,
			debugLogs: collectDebugLogs(failure),
			artifacts: job.artifacts || [],
			progress: job.progress,
		});
		this.pruneRecent();
		this.emitChange();
		this.drain();
	}

	artifactBytes() {
		let total = 0;
		for (const artifacts of this.artifacts.values()) {
			for (const artifact of Array.isArray(artifacts) ? artifacts : []) {
				total += artifact && artifact.bytes && artifact.bytes.length ? artifact.bytes.length : 0;
			}
		}
		return total;
	}

	pruneRecent() {
		const now = this.now();
		this.recent = this.recent.filter((job) => {
			const finishedAt = Number(job.finishedAt || 0);
			if (!finishedAt) return true;
			return now - finishedAt <= this.retentionMs;
		}).slice(0, this.maxRecent);
		const keepArtifacts = new Set(this.recent.map((recent) => String(recent.id)));
		for (const id of this.artifacts.keys()) {
			if (!keepArtifacts.has(id)) this.artifacts.delete(id);
		}
		for (let index = this.recent.length - 1; index >= 0 && this.artifactBytes() > this.maxArtifactBytes; index -= 1) {
			const oldest = this.recent[index];
			this.artifacts.delete(String(oldest.id));
			if (Array.isArray(oldest.artifacts)) oldest.artifacts = [];
		}
	}

	compact(job) {
		const referenceTime = job.finishedAt || this.now();
		const startedAt = job.startedAt || job.createdAt;
		const compacted = {
			id: job.id,
			request_id: job.requestId,
			short_request_id: shortRequestId(job.requestId || String(job.id)),
			type: job.type,
			model: job.model,
			provider: job.provider || '',
			provider_label: job.providerLabel || '',
			workflow: job.workflow || '',
			skills: Array.isArray(job.skills) ? job.skills : [],
			status: job.status,
			started_at: job.startedAt || 0,
			finished_at: job.finishedAt || 0,
			elapsed_ms: Math.max(0, referenceTime - startedAt),
		};
		if (job.errorMessage) {
			compacted.error_message = job.errorMessage;
		}
		if (Number.isFinite(job.progress)) compacted.progress_percent = job.progress;
		if (job.quarantined) { compacted.quarantined = true; compacted.termination_confirmed = false; compacted.requires_operator_recovery = true; }
		if (job.sessionOutput) {
			compacted.session_output = job.sessionOutput;
		}
		if (job.sessionInput) {
			compacted.session_input = job.sessionInput;
		}
		if (Array.isArray(job.debugLogs) && job.debugLogs.length) {
			compacted.debug_logs = job.debugLogs;
		}
		if (Array.isArray(job.artifacts) && job.artifacts.length) {
			compacted.artifacts = job.artifacts;
		}
		return compacted;
	}

	artifact(jobId, index, origin = '') {
		this.pruneRecent();
		const artifacts = this.artifacts.get(String(jobId));
		const item = artifacts && artifacts[Number(index)];
		if (!item) {
			return null;
		}
		if (origin) {
			const numericId = Number(jobId);
			const recent = this.recent.find((job) => job.id === numericId);
			const running = this.running.get(numericId);
			const job = recent || running;
			if (!job || !jobMatchesOrigin(job, origin)) {
				return null;
			}
		}
		return { mime_type: item.mime_type, bytes: item.bytes };
	}

	artifactByRequestId(requestId, origin = '') {
		this.pruneRecent();
		const value = String(requestId || '').trim();
		if (!value) return null;
		const recent = this.recent.find((job) => job.requestId === value && jobMatchesOrigin(job, origin));
		return recent ? this.artifact(recent.id, 0) : null;
	}

	/* An origin limits the snapshot to the jobs that origin created. Local
	 * viewers pass no origin and see every job. */
	snapshot(origin = '') {
		this.pruneRecent();
		const scoped = !!String(origin || '').trim();
		const visible = (job) => !scoped || jobMatchesOrigin(job, origin);
		const active = Array.from(this.running.values()).filter(visible);
		const queued = this.queue.filter(visible);
		return {
			running_count: active.length,
			queued_count: queued.length,
			max_concurrent: this.maxConcurrent,
			retention_ms: this.retentionMs,
			active: active.map((job) => this.compact(job)),
			queued: queued.map((job) => this.compact(job)),
			recent: this.recent.filter(visible).map((job) => this.compact(job)),
		};
	}

	emitChange() {
		const snapshot = this.snapshot();
		// Observers run after state changes. Their failures cannot undo admission
		// or interrupt start/finish/quarantine and strand a reserved GPU job.
		try { Promise.resolve(this.onChange(snapshot)).catch(error => this._reportChangeError(error)); }
		catch (error) { this._reportChangeError(error); }
	}

	_reportChangeError(error) {
		// Diagnostics are also observers, never part of the scheduling contract.
		try { Promise.resolve(this.onChangeError(error)).catch(logObserverFailure); }
		catch { logObserverFailure(); }
	}
}

module.exports = {
	JobManager,
	clampMaxConcurrent,
	DEFAULT_CANCEL_GRACE_MS,
	DEFAULT_MAX_ARTIFACT_BYTES,
	DEFAULT_MAX_RECENT,
	DEFAULT_RECENT_RETENTION_MS,
	collectDebugLogs,
	collectImageArtifacts: collectMediaArtifacts,
	collectMediaArtifacts,
	collectSessionOutput,
	normalizeDiagnosticText,
	publicJobsSnapshot,
	redactSessionInput,
	extractRuntimeMetadata,
	shortRequestId,
	truncateOutput,
};

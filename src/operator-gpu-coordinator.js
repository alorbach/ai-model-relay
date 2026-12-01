'use strict';

const { JobManager } = require('./job-manager');
const { D3D12_QUEUE_EVIDENCE, D3D12_CAPACITY_REASONS, D3D12_CAPACITY_TIMING, projectD3D12RendererCheck } = require('./remotion-probe-config');

// Internal fixtures only. Adding another acceptance test requires a code change.
// The trusted runner implements this fixture; there is no command/path/upload API.
const REMOTION_WEBGL_FIXTURE = Object.freeze({
	id: 'remotion-webgl-128-v1',
	compositionId: 'HardwareTest',
	width: 128,
	height: 128,
	fps: 30,
	frames: 30,
	requireHardwareWebgl: true,
});
const REMOTION_D3D12_FIXTURE = Object.freeze({
	...REMOTION_WEBGL_FIXTURE,
	id: 'remotion-d3d12-128-v1',
	compositionId: 'D3D12Fixture',
});
// CPU-only source and isolation receipt: docs/remotion-operator-probe-image.json.
// This pin admits one hardware probe; it grants no public rendering approval.
const APPROVED_REMOTION_PROBE_IMAGE_ID = 'sha256:90103e6dcd76f1540bc29df037e66cf28bdff97e2bd6556446a405b5dcbd60c3';

function gpuJob(job) {
	// Match JobManager's GPU reservation policy, including ASR CPU fallback.
	return job.resource === 'gpu' || ['local-upscale', 'local-image', 'local-asr', 'local-encode'].includes(job.provider);
}

function refusal(code, message) {
	const error = new Error(message);
	error.code = code;
	return error;
}

function d3d12CapacityEvidence(value) {
	if (!value) return null;
	const { reason, samples, elapsed_ms } = value;
	const { windowMs, closeGraceMs, retryDelayMs } = D3D12_CAPACITY_TIMING;
	if (!D3D12_CAPACITY_REASONS.includes(reason) || !Number.isInteger(samples) || samples < 0 ||
		samples > Math.ceil(windowMs / retryDelayMs) || !Number.isInteger(elapsed_ms) || elapsed_ms < 0 || elapsed_ms > windowMs + closeGraceMs) {
		return null;
	}
	return Object.freeze({ reason, samples, elapsed_ms });
}

const IMMUTABLE_IMAGE = /^sha256:[0-9a-f]{64}$/;
const validImageId = value => typeof value === 'string' && value.length === 71 && IMMUTABLE_IMAGE.test(value);

/** Local operator capability, never attach to HTTP/client dispatch.
 * Construction is trusted application wiring: imageId must be an immutable
 * locally inspected image ID and runFixture must verify worker termination.
 * This component neither starts a process nor verifies an installed image.
 * In-memory quarantine cannot establish safety after an application restart.
 */
class OperatorGpuCoordinator {
	#manager;
	#enabled;
	#imageId;
	#runFixture;
	#owned = new Set();
	#admitting = false;

	constructor({ jobManager, enabled = false, imageId, runFixture } = {}) {
		if (!(jobManager instanceof JobManager)) throw new TypeError('The shared JobManager is required.');
		if (enabled !== false && enabled !== true) throw new TypeError('enabled must be a boolean.');
		if (enabled && !validImageId(imageId)) {
			throw new TypeError('A locally inspected immutable sha256 image ID is required.');
		}
		if (enabled && typeof runFixture !== 'function') throw new TypeError('A trusted fixture runner is required.');
		this.#manager = jobManager;
		this.#enabled = enabled;
		this.#imageId = imageId;
		this.#runFixture = runFixture;
	}

	submit(testId) {
		if (!this.#enabled) throw refusal('operator_gpu_disabled', 'Operator GPU acceptance is disabled.');
		const fixture = [REMOTION_WEBGL_FIXTURE, REMOTION_D3D12_FIXTURE].find(candidate => candidate.id === testId);
		if (arguments.length !== 1 || !fixture) {
			throw refusal('operator_gpu_unknown_test', 'An internal acceptance test ID is required.');
		}
		// No await, callbacks or external snapshot hooks between inspection and
		// reservation. enqueue synchronously inserts into the actual shared queue.
		if (this.#admitting || [...this.#manager.running.values(), ...this.#manager.queue].some(gpuJob)) {
			throw refusal('operator_gpu_busy', 'A GPU job is active or queued.');
		}
		this.#admitting = true;
		try {
			const handle = this.#manager.enqueue({
				type: 'operator-gpu-acceptance',
				provider: 'operator-gpu-acceptance',
				model: fixture.id,
				resource: 'gpu',
			}, (context) => this.#runFixture(Object.freeze({
				fixture,
				imageId: this.#imageId,
				context: Object.freeze(context),
			})));
			this.#owned.add(handle.id);
			// Keep only active ownership. Quarantine remains in JobManager and is
			// deliberately not released through this operator capability.
			const promise = handle.promise.finally(() => this.#owned.delete(handle.id));
			return Object.freeze({ id: handle.id, promise });
		} finally {
			this.#admitting = false;
		}
	}

	cancel(jobId) {
		// No request-ID lookup, mass cancellation or caller-selected owner.
		return this.#owned.has(jobId) && this.#manager.cancel(jobId);
	}
}

/** One local startup attempt. The shared manager owns both scheduling and quarantine. */
function createStartupRemotionProbe({ jobManager, enabled, d3d12 = false, imageId, approvedImageId = APPROVED_REMOTION_PROBE_IMAGE_ID,
	runProbe, report, deadlineMs = 120000 }) {
	const base = { test: d3d12 ? 'remotion-d3d12-webgl' : 'remotion-hardware-webgl', publication_approved: false,
		...(d3d12 ? D3D12_QUEUE_EVIDENCE : {}) };
	let status = Object.freeze({ ...base, outcome: enabled ? 'waiting_for_startup' : 'disabled', termination_confirmed: null });
	let attempt, handle, closing = false, began = false;
	let capacityCheck = null;
	let rendererCheck = null;
	let mesaSurfaceless = false;
	let mesa25 = false;
	const deadline = new AbortController();
	const record = (outcome, termination_confirmed, elapsed_ms) => {
		status = Object.freeze({ ...base, outcome, termination_confirmed, elapsed_ms,
			...(capacityCheck ? { capacity_check: capacityCheck } : {}), ...(rendererCheck ? { renderer_check: rendererCheck } : {}),
			...(mesaSurfaceless ? { mesa_surfaceless: true } : {}), ...(mesa25 ? { mesa25: true } : {}) });
		try { report?.(status); } catch { /* Diagnostics do not own the reservation. */ }
		return status;
	};

	function start() {
		if (began || closing || !enabled) return attempt;
		began = true;
		if (!validImageId(approvedImageId)) return (attempt = Promise.resolve(record('acceptance_required', true, 0)));
		if (!validImageId(imageId)) return (attempt = Promise.resolve(record('configuration_required', true, 0)));
		if (imageId !== approvedImageId) return (attempt = Promise.resolve(record('image_unverified', true, 0)));
		const startedAt = process.hrtime.bigint();
		const elapsed = () => Number((process.hrtime.bigint() - startedAt) / 1000000n);
		let running = false;
		async function runFixture({ imageId, context }) {
				running = true;
				status = Object.freeze({ ...base, outcome: 'running', termination_confirmed: null, elapsed_ms: elapsed() });
				const signal = AbortSignal.any([context.signal, deadline.signal]);
				const session = Object.freeze({ signal });
				let onDeadline;
				const expired = new Promise(resolve => {
					onDeadline = () => resolve({ success: false, termination_confirmed: false });
					deadline.signal.addEventListener('abort', onDeadline, { once: true });
				});
				try {
					const result = await Promise.race([runProbe(imageId, session), expired]);
					const confirmed = result?.termination_confirmed === true;
					if (d3d12) {
						mesaSurfaceless = result?.mesa_surfaceless === true;
						mesa25 = result?.mesa25 === true;
						capacityCheck = d3d12CapacityEvidence(result?.capacity_check);
						rendererCheck = projectD3D12RendererCheck(result?.renderer_check);
					}
					return {
						success: confirmed && result?.success === true && !signal.aborted,
						termination_confirmed: confirmed,
						category: signal.aborted ? 'cancelled' : 'runtime',
						code: ['remotion_operator_configuration_required', 'remotion_operator_image_unverified', 'remotion_gpu_unavailable',
							'remotion_gpu_capacity_unverified', 'remotion_gpu_capacity_insufficient', 'remotion_busy', 'remotion_timeout'].includes(result?.code) ? result.code : 'operator_gpu_probe_finished',
					};
				} catch {
					return { success: false, termination_confirmed: false };
				} finally {
					deadline.signal.removeEventListener('abort', onDeadline);
				}
		}
		let coordinator;
		try {
			coordinator = new OperatorGpuCoordinator({ jobManager, enabled: true, imageId, runFixture });
			handle = coordinator.submit(d3d12 ? REMOTION_D3D12_FIXTURE.id : REMOTION_WEBGL_FIXTURE.id);
		} catch (error) {
			return (attempt = Promise.resolve(record(error?.code === 'operator_gpu_busy' ? 'busy' : 'admission_failed', true, elapsed())));
		}
		status = Object.freeze({ ...base, outcome: 'queued', termination_confirmed: null, elapsed_ms: elapsed() });
		const timer = setTimeout(() => {
			if (!running) coordinator.cancel(handle.id);
			deadline.abort();
		}, deadlineMs);
		const settle = result => {
			clearTimeout(timer);
			const confirmed = result?.termination_confirmed === true;
			let outcome = 'failed';
			if (!confirmed) outcome = 'quarantined';
			else if (deadline.signal.aborted || result.code === 'remotion_timeout') outcome = 'timed_out';
			else if (result.success === true) outcome = 'passed';
			else if (result.category === 'cancelled') outcome = 'cancelled';
			else if (result.code === 'remotion_operator_configuration_required') outcome = 'configuration_required';
			else if (result.code === 'remotion_operator_image_unverified') outcome = 'image_unverified';
			else if (result.code === 'remotion_gpu_unavailable') outcome = 'hardware_unavailable';
			else if (result.code === 'remotion_gpu_capacity_unverified') outcome = 'gpu_capacity_unverified';
			else if (result.code === 'remotion_gpu_capacity_insufficient') outcome = 'gpu_capacity_insufficient';
			else if (result.code === 'remotion_busy') outcome = 'busy';
			return record(outcome, confirmed, elapsed());
		};
		attempt = handle.promise.then(settle, () => settle(null));
		cancel = () => coordinator.cancel(handle.id);
		return attempt;
	}
	let cancel = () => {};
	async function close() {
		closing = true;
		cancel();
		const result = await attempt;
		if (result?.termination_confirmed === false) {
			throw refusal('REMOTION_OPERATOR_GPU_SHUTDOWN_UNCONFIRMED', 'Operator GPU probe termination is unconfirmed.');
		}
	}
	return { start, close, status: () => status };
}

module.exports = { OperatorGpuCoordinator, createStartupRemotionProbe, APPROVED_REMOTION_PROBE_IMAGE_ID };

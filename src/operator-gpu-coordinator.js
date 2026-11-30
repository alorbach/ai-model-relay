'use strict';

const { JobManager } = require('./job-manager');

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

function gpuJob(job) {
	// Match JobManager's GPU reservation policy, including ASR CPU fallback.
	return job.resource === 'gpu' || ['local-upscale', 'local-image', 'local-asr', 'local-encode'].includes(job.provider);
}

function refusal(code, message) {
	const error = new Error(message);
	error.code = code;
	return error;
}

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
		if (enabled && (typeof imageId !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(imageId))) {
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
		if (arguments.length !== 1 || testId !== REMOTION_WEBGL_FIXTURE.id) {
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
				model: REMOTION_WEBGL_FIXTURE.id,
				resource: 'gpu',
			}, (context) => this.#runFixture(Object.freeze({
				fixture: REMOTION_WEBGL_FIXTURE,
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

module.exports = { OperatorGpuCoordinator };

'use strict';

const { createHash, randomBytes } = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { createAsrSandbox, QWEN_DIAGNOSTIC_CODES } = require('./asr-sandbox');
const { WHISPER_EVIDENCE_IMAGES } = require('./asr-whisper-evidence');
const { QWEN_INFERENCE_IMAGES } = require('./asr-qwen-evidence');
const { JobManager } = require('./job-manager');
const { GPU_SCOPE, relayGpuSlotBusy, checkMediaOperatorGpu } = require('./media-operator-gpu-preflight');

// CPU provisioning receipts pin exactly which images an operator may test.
// No entry here grants API admission or overrides the legacy ASR evidence gate.
const PROBE_IMAGES = Object.freeze({
	'whisper-small': 'sha256:22e67454071d06a2e8b6002a66065f281fbc74157b05d875e4e9d2d30271d58c',
	'whisper-medium': 'sha256:bfe4e90a5c97495bc86bb639c38e64e89addf57ee53efda6d72f67d97f43e6f5',
	'whisper-large-v3': 'sha256:1c15d3efaa1f9c95159d8c673216f200263dc39d346f0c22efc7599a93d88837',
	'qwen3-asr-0.6b': 'sha256:dc74aa05d145c8b91dae19eb99ff26456ba3b34e89eda32ff01239d28a1b66b5',
	'qwen3-asr-1.7b': 'sha256:43f1a99b518d12f142a29d8bfd1c0a50ec01d2e512614d36e85440eff6e9822d',
	'qwen3-forced-aligner-0.6b': 'sha256:0bd3cf33440c0f6685ebc276976be6271e78555aa880ff52c6e595b2f151267e',
});
const ASR_OPERATOR_MODELS = Object.freeze(Object.keys(PROBE_IMAGES));
// CPU-verified children in sandbox/asr/qwen-diagnostics/cpu-overlay.receipt.json.
// Only an explicit one-shot diagnostic selector can use these images.
const QWEN_DIAGNOSTIC_IMAGES = Object.freeze({
	'qwen3-asr-0.6b': {
		image_id: 'sha256:2cdeac43eecb955832213c73200410fac504743588aba5e591defc590f5db842',
		parent_image_id: 'sha256:dc74aa05d145c8b91dae19eb99ff26456ba3b34e89eda32ff01239d28a1b66b5',
	},
	'qwen3-forced-aligner-0.6b': {
		image_id: 'sha256:f26a529768dcdd8caeebe5ff16d792913104c8c548e64eb4d1bea529b9fec954',
		parent_image_id: 'sha256:0bd3cf33440c0f6685ebc276976be6271e78555aa880ff52c6e595b2f151267e',
	},
	'qwen3-asr-1.7b': {
		image_id: 'sha256:a8ecb1fd820f2f40222bed82ac4e444ee4831caa7f729b713b747a93601cd69b',
		parent_image_id: 'sha256:43f1a99b518d12f142a29d8bfd1c0a50ec01d2e512614d36e85440eff6e9822d',
	},
});
// CPU-verified grandchildren in sandbox/asr/qwen-alignment-retry/cpu-overlay.receipt.json.
const QWEN_ALIGNMENT_RETRY_IMAGES = Object.freeze({
	'qwen3-asr-0.6b': {
		image_id: 'sha256:3e8c68a83cd2c509ae8324f6d35599610bbf3d01feef2b7d7a7d5c63e1990de1',
		parent_image_id: 'sha256:2cdeac43eecb955832213c73200410fac504743588aba5e591defc590f5db842',
	},
	'qwen3-forced-aligner-0.6b': {
		image_id: 'sha256:06b0e279c4c0a3c6a459d4dfc564feadad0a70ebd2f49cd811c58713bfeedd43',
		parent_image_id: 'sha256:f26a529768dcdd8caeebe5ff16d792913104c8c548e64eb4d1bea529b9fec954',
	},
});
const QWEN_DIAGNOSTIC_PREFIX = 'qwen-diagnostics:';
const QWEN_ALIGNMENT_RETRY_SUFFIX = ':alignment-retry';
const WHISPER_EVIDENCE_PREFIX = 'whisper-evidence:';
const QWEN_EVIDENCE_PREFIX = 'qwen-evidence:';
const OPERATOR_JOB = 'operator-gpu-acceptance';

// Fixed operator admission floors in MiB, using the existing host ASR model
// profiles plus 1 GiB of headroom. They are snapshots, never GPU quotas.
const MINIMUM_FREE_MIB = Object.freeze({
	'whisper-small': 3072, 'whisper-medium': 5120, 'whisper-large-v3': 9216,
	'qwen3-asr-0.6b': 7024, 'qwen3-asr-1.7b': 11024, 'qwen3-forced-aligner-0.6b': 7024,
});

const FIXTURE_PATH = path.join(__dirname, '..', 'asr-provision-smoke.wav');
const FIXTURE_SHA256 = '2acca48a4b113df384b94ec7916e3f290ac2631b7eb0fc5dee538ba53f3ef07f';
const FIXTURE_BYTE_LENGTH = 186126;
const FIXTURE_HEADER_BYTES = 46;
const PCM_BYTES_PER_SECOND = 32000;
const REFERENCE = 'This is a short test. Speech is recognized safely inside a sandbox.';
const normalize = value => String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const normalizeTimedWords = words => normalize(words.map(word => word.word).join(' '));
const REFERENCE_NORMALIZED = normalize(REFERENCE);
const SANDBOX_CODES = new Set([
	'asr_sandbox_failed', 'asr_exit_unconfirmed', 'asr_output_invalid', 'asr_word_timestamps_missing',
	'asr_failed', 'asr_timeout', 'asr_cancelled', 'asr_input_error', 'asr_input_limit', 'asr_output_limit', 'asr_cli_error',
	'asr_container_out_of_memory', 'asr_worker_exit_failed', ...Object.values(QWEN_DIAGNOSTIC_CODES),
]);

function readFixture() {
	if (fs.statSync(FIXTURE_PATH).size !== FIXTURE_BYTE_LENGTH) throw new Error('Invalid ASR probe fixture.');
	const bytes = fs.readFileSync(FIXTURE_PATH);
	if (createHash('sha256').update(bytes).digest('hex') !== FIXTURE_SHA256) throw new Error('Invalid ASR probe fixture.');
	return bytes;
}

function* repeatedFixture(bytes) {
	// This fixed WAV is 16 kHz, mono PCM16. Extend it for cancellation by
	// repeating only its samples and writing the two RIFF lengths in its header.
	const total = 480 * PCM_BYTES_PER_SECOND;
	const header = Buffer.from(bytes.subarray(0, FIXTURE_HEADER_BYTES));
	const samples = bytes.subarray(FIXTURE_HEADER_BYTES);
	header.writeUInt32LE(total + header.length - 8, 4);
	header.writeUInt32LE(total, header.length - 4);
	yield header;
	for (let remaining = total; remaining > 0; remaining -= samples.length) {
		yield samples.subarray(0, remaining);
	}
}

function fixtureFailure(result) {
	if (result.backend !== 'cuda') return 'backend_not_cuda';
	if (result.language !== 'en') return 'language_mismatch';
	if (!Number.isFinite(result.duration) ||
		Math.abs(result.duration - (FIXTURE_BYTE_LENGTH - FIXTURE_HEADER_BYTES) / PCM_BYTES_PER_SECOND) > 0.1) return 'duration_mismatch';
	if (normalize(result.text) !== REFERENCE_NORMALIZED) return 'transcript_mismatch';
	if (!Array.isArray(result.words) || result.words.length === 0) return 'words_missing';
	let previousStart = 0;
	for (const word of result.words) {
		if (!word || !Number.isFinite(word.start) || !Number.isFinite(word.end) || word.start < previousStart ||
			word.end <= word.start || word.end > result.duration + 0.1) return 'word_timing_invalid';
		previousStart = word.start;
	}
	if (normalizeTimedWords(result.words) !== REFERENCE_NORMALIZED) return 'word_coverage_mismatch';
	return null;
}

function wordCoverageEvidence(words) {
	const timed = normalizeTimedWords(words);
	return Object.freeze({ reference_tokens: REFERENCE_NORMALIZED.split(' ').length,
		timed_tokens: timed ? timed.split(' ').length : 0, timing_entries: words.length,
		same_alphanumeric_sequence: timed.replaceAll(' ', '') === REFERENCE_NORMALIZED.replaceAll(' ', '') });
}

function verifiedOverlayId(overlays, modelId, parentImageId) {
	if (!parentImageId || !Object.hasOwn(overlays, modelId)) return null;
	const reviewed = overlays[modelId];
	return reviewed && reviewed.parent_image_id === parentImageId && typeof reviewed.image_id === 'string' &&
		reviewed.image_id.length === 71 && /^sha256:[0-9a-f]{64}$/.test(reviewed.image_id) &&
		reviewed.image_id !== parentImageId && !Object.values(PROBE_IMAGES).includes(reviewed.image_id) ? reviewed.image_id : null;
}

/** Local startup capability with a fixed speech fixture and no HTTP dispatch. */
function createStartupAsrProbe({ jobManager, modelId: selector, dockerExecutable, report,
	gpuPreflight = checkMediaOperatorGpu, createWorker = createAsrSandbox,
	whisperEvidenceImages = WHISPER_EVIDENCE_IMAGES, qwenDiagnosticImages = QWEN_DIAGNOSTIC_IMAGES,
	qwenInferenceImages = QWEN_INFERENCE_IMAGES }) {
	if (!(jobManager instanceof JobManager)) throw new TypeError('The shared JobManager is required.');
	const qwenEvidenceRequested = typeof selector === 'string' && selector.startsWith(QWEN_EVIDENCE_PREFIX);
	const diagnosticRequested = typeof selector === 'string' && selector.startsWith(QWEN_DIAGNOSTIC_PREFIX);
	const qwenRequested = diagnosticRequested || qwenEvidenceRequested;
	const diagnosticRetry = diagnosticRequested && selector.endsWith(QWEN_ALIGNMENT_RETRY_SUFFIX);
	const alignmentRetry = diagnosticRetry || qwenEvidenceRequested;
	const whisperEvidenceRequested = typeof selector === 'string' && selector.startsWith(WHISPER_EVIDENCE_PREFIX);
	const modelId = qwenEvidenceRequested ? selector.slice(QWEN_EVIDENCE_PREFIX.length) :
		diagnosticRequested ? selector.slice(QWEN_DIAGNOSTIC_PREFIX.length,
			diagnosticRetry ? -QWEN_ALIGNMENT_RETRY_SUFFIX.length : undefined) :
		whisperEvidenceRequested ? selector.slice(WHISPER_EVIDENCE_PREFIX.length) : selector;
	const knownModel = typeof modelId === 'string' && Object.hasOwn(PROBE_IMAGES, modelId) &&
		(!qwenRequested || modelId.startsWith('qwen3-')) && (!whisperEvidenceRequested || modelId.startsWith('whisper-'));
	const baseImageId = knownModel ? PROBE_IMAGES[modelId] : null;
	const overlayRequested = qwenRequested || whisperEvidenceRequested;
	const firstOverlay = overlayRequested ? verifiedOverlayId(whisperEvidenceRequested ? whisperEvidenceImages : qwenDiagnosticImages,
		modelId, baseImageId) : null;
	const retryImageId = alignmentRetry ? verifiedOverlayId(QWEN_ALIGNMENT_RETRY_IMAGES, modelId, firstOverlay) : null;
	const imageId = qwenEvidenceRequested ? verifiedOverlayId(qwenInferenceImages, modelId, retryImageId) :
		alignmentRetry ? retryImageId : overlayRequested ? firstOverlay : baseImageId;
	const instrumented = !!imageId && (whisperEvidenceRequested || qwenEvidenceRequested);
	const base = { test: 'asr-legacy-cuda', model_id: knownModel ? modelId : null, image_id: imageId,
		fixture_sha256: FIXTURE_SHA256, activation_approved: false, ...GPU_SCOPE };
	if (diagnosticRequested) base.probe_mode = 'qwen_diagnostics';
	if (qwenEvidenceRequested) base.probe_mode = 'qwen_inference_cancellation';
	if (alignmentRetry) base.alignment_retry = true;
	if (whisperEvidenceRequested) base.probe_mode = 'whisper_inference_cancellation';
	if (imageId && overlayRequested) base.parent_image_id = qwenEvidenceRequested ? retryImageId : alignmentRetry ? firstOverlay : baseImageId;
	const owner = { origin: 'https://asr-operator.invalid', ownerHash: randomBytes(32).toString('hex') };
	const checks = { cuda_word_timestamps: false, observed_running_before_cancel: false,
		container_cancelled_and_removed_after_start: false, inference_cancellation_verified: false };
	let status = Object.freeze({ ...base, ...checks, outcome: selector ? 'waiting_for_startup' : 'disabled', termination_confirmed: null });
	let attempted = false, closing = false, handle, attempt, evidenceOutcome;
	function record(outcome, confirmed, { code, failure_reason, sandbox_code, word_coverage } = {}) {
		status = Object.freeze({ ...base, ...checks, outcome, termination_confirmed: confirmed,
			...(code ? { code } : {}), ...(failure_reason ? { failure_reason } : {}), ...(sandbox_code ? { sandbox_code } : {}),
			...(word_coverage ? { word_coverage } : {}) });
		try { Promise.resolve(report?.(status)).catch(() => {}); } catch { /* Reporting cannot affect the GPU reservation. */ }
		return status;
	}

	function start() {
		if (attempted || closing || !selector) return attempt;
		attempted = true;
		if (!knownModel) return (attempt = Promise.resolve(record('unknown_model', true)));
		if (!imageId) return (attempt = Promise.resolve(record('diagnostic_image_unavailable', true)));
		if (typeof dockerExecutable !== 'string' || !path.isAbsolute(dockerExecutable) ||
			!['linux', 'win32'].includes(process.platform)) return (attempt = Promise.resolve(record('configuration_required', true)));
		if (relayGpuSlotBusy(jobManager)) return (attempt = Promise.resolve(record('busy', true)));
		let bytes;
		try { bytes = readFixture(); } catch { return (attempt = Promise.resolve(record('fixture_unavailable', true))); }
		const options = { enabled: true, dockerExecutable, imageId, legacyContract: true, verifyRemoval: true,
			operatorProbe: true, qwenDiagnostic: qwenRequested, timeoutMs: 120000 };
		const settings = { language: 'en', reference_text: modelId === 'qwen3-forced-aligner-0.6b' ? REFERENCE : '' };
		const minimumFreeMiB = MINIMUM_FREE_MIB[modelId];
		const requestId = instrumented ? randomBytes(16).toString('hex') : undefined;
		if (qwenEvidenceRequested) base.cancellation_fixture_sha256 = FIXTURE_SHA256;
		else if (instrumented) {
			const hash = createHash('sha256');
			for (const chunk of repeatedFixture(bytes)) hash.update(chunk);
			base.cancellation_fixture_sha256 = hash.digest('hex');
		}
		try {
			handle = jobManager.enqueue({ ...owner, type: OPERATOR_JOB, provider: OPERATOR_JOB, model: modelId,
				resource: 'gpu', requestId, allowOwnerRunningCancel: instrumented }, async ({ signal }) => {
				status = Object.freeze({ ...base, ...checks, outcome: 'running', termination_confirmed: null });
				const failure = (outcome, confirmed = true) => ({ success: false, outcome, termination_confirmed: confirmed });
				const preflight = await gpuPreflight({ signal, dockerExecutable, minimumFreeMiB });
				if (preflight) return preflight;
				if (signal.aborted) return failure('cancelled');
				const inference = await createWorker(options).run(settings, { signal }, Readable.from([bytes]));
				if (inference?.termination_confirmed !== true) return failure('quarantined', false);
				if (signal.aborted) return failure('cancelled');
				if (inference.success !== true) {
					return { ...failure('inference_failed'), failure_reason: 'worker_failed',
						sandbox_code: SANDBOX_CODES.has(inference.code) ? inference.code : undefined };
				}
				const reason = fixtureFailure(inference);
				if (reason) {
					const evidence = { ...failure('inference_failed'), failure_reason: reason };
					if (qwenRequested && reason === 'word_coverage_mismatch') evidence.word_coverage = wordCoverageEvidence(inference.words);
					return evidence;
				}
				checks.cuda_word_timestamps = true;
				if (diagnosticRequested) return { success: true, outcome: 'passed', termination_confirmed: true };

				const cancellationPreflight = await gpuPreflight({ signal, dockerExecutable, minimumFreeMiB });
				if (cancellationPreflight) return cancellationPreflight;
				if (signal.aborted) return failure('cancelled');
				if (instrumented) {
					let requested = false;
					const callback = qwenEvidenceRequested ? 'onQwenForward' : 'onWhisperDecode';
					const worker = createWorker({ ...options, [callback]() {
						if (signal.aborted || closing) return false;
						requested = jobManager.cancelOwnedByRequestId(requestId, owner, OPERATOR_JOB, OPERATOR_JOB) === 'cancelling';
						return requested;
					} });
					const cancelled = await worker.run(settings, { signal }, Readable.from(qwenEvidenceRequested ? [bytes] : repeatedFixture(bytes)));
					if (cancelled?.termination_confirmed !== true) return failure('quarantined', false);
					if (closing || (!requested && signal.aborted)) return failure('cancelled');
					const verified = qwenEvidenceRequested ? cancelled?.qwen_inference_interrupted : cancelled?.whisper_inference_interrupted;
					if (!requested || cancelled.success !== false || cancelled.code !== 'asr_cancelled' || verified !== true) {
						if (requested) evidenceOutcome = 'cancellation_failed';
						return failure('cancellation_failed');
					}
					checks.observed_running_before_cancel = true;
					checks.container_cancelled_and_removed_after_start = true;
					checks.inference_cancellation_verified = true;
					evidenceOutcome = 'passed';
					return { success: true, outcome: evidenceOutcome, termination_confirmed: true };
				}
				const cancellation = new AbortController();
				const cancelSignal = AbortSignal.any([signal, cancellation.signal]);
				const worker = createWorker({ ...options, onContainerRunning() {
					checks.observed_running_before_cancel = true;
					cancellation.abort();
				} });
				const cancelled = await worker.run(settings, { signal: cancelSignal }, Readable.from(repeatedFixture(bytes)));
				if (cancelled?.termination_confirmed !== true) return failure('quarantined', false);
				if (signal.aborted) return failure('cancelled');
				if (!checks.observed_running_before_cancel || cancelled.success !== false || cancelled.code !== 'asr_cancelled') return failure('cancellation_failed');
				checks.container_cancelled_and_removed_after_start = true;
				return { success: true, outcome: 'passed', termination_confirmed: true };
			});
		} catch { return (attempt = Promise.resolve(record('admission_failed', true))); }
		status = Object.freeze({ ...base, ...checks, outcome: 'queued', termination_confirmed: null });
		attempt = handle.promise.then(result => {
			if (result?.termination_confirmed !== true) return record('quarantined', false);
			if (result.category === 'cancelled') return record(evidenceOutcome || 'cancelled', true);
			if (result.code) return record('preflight_failed', true, { code: result.code });
			return record(result.outcome, true, result);
		}, () => record('quarantined', false));
		if (closing) jobManager.cancelOwned(handle.id, owner);
		return attempt;
	}

	async function close() {
		closing = true;
		if (handle) jobManager.cancelOwned(handle.id, owner);
		if ((await attempt)?.termination_confirmed === false) {
			throw Object.assign(new Error('Operator ASR probe termination is unconfirmed.'), {
				code: 'ASR_OPERATOR_GPU_SHUTDOWN_UNCONFIRMED', termination_confirmed: false,
			});
		}
	}
	return { start, close, status: () => status };
}

module.exports = { ASR_OPERATOR_MODELS, createStartupAsrProbe };

'use strict';

const { ASR_OPERATOR_MODELS, createStartupAsrProbe } = require('./asr-legacy-operator-probe');
const { createStartupImageUpscaleProbe } = require('./upscale-image-operator-probe');
const { PROFILES } = require('./upscale-image-models');
const { GPU_SCOPE } = require('./media-operator-gpu-preflight');

const TEST = 'media-gpu-acceptance-batch-v1';
const MEDIA_OPERATOR_PROBE_DEADLINE_MS = 40 * 60 * 1000;
const IMAGE_NOT_RUN = Object.freeze({ outcome: 'not_run',
	models: Object.freeze(Object.keys(PROFILES).map(model => Object.freeze({ model, outcome: 'not_run' }))) });

function createStartupMediaProbeBatch({
	jobManager, enabled, conflictingRequest, isListening, asrDocker, imageDocker, reportAsr, reportImage, report,
	deadlineMs = MEDIA_OPERATOR_PROBE_DEADLINE_MS, now = () => performance.now(),
}) {
	const asr = ASR_OPERATOR_MODELS.map(model_id => Object.freeze({ model_id, outcome: 'not_run' }));
	let image = IMAGE_NOT_RUN;
	let active, attempt, activeClose, closePromise, stopReason;
	let deadlineAt = Infinity;
	let status = snapshot(enabled ? 'waiting_for_startup' : 'disabled', null);

	function snapshot(outcome, termination_confirmed) {
		return Object.freeze({ test: TEST, ...GPU_SCOPE, publication_approved: false, outcome, termination_confirmed,
			deadline_ms: deadlineMs, ...(stopReason ? { stop_reason: stopReason } : {}),
			asr: Object.freeze([...asr]), image_upscale: image });
	}

	function record(outcome, confirmed) {
		status = snapshot(outcome, confirmed);
		try { Promise.resolve(report?.(status)).catch(() => {}); } catch { /* Reporting cannot affect cleanup. */ }
		return status;
	}

	async function runOne(probe) {
		active = probe;
		const evidence = await probe.start();
		if (!evidence) throw new Error('Missing media probe termination evidence.');
		if (activeClose && (await activeClose) === false) {
			return Object.freeze({ ...evidence, outcome: 'quarantined', termination_confirmed: false });
		}
		if (evidence.termination_confirmed === true) active = undefined;
		return evidence;
	}

	function requestStop(reason) {
		stopReason ||= reason;
		if (active && !activeClose) {
			const current = active;
			activeClose = Promise.resolve().then(() => current.close()).then(() => true, () => false);
		}
		return activeClose;
	}

	function checkStop() {
		// Check between reservations even if the timer callback has yet to run.
		if (now() >= deadlineAt) requestStop('timed_out');
		if (!isListening()) requestStop('cancelled');
		return stopReason;
	}

	function stopAfter(evidence) {
		if (evidence.termination_confirmed !== true) return record('quarantined', false);
		const stopped = checkStop();
		if (stopped || evidence.outcome === 'cancelled') return record(stopped || 'cancelled', true);
		if (evidence.outcome === 'busy') return record('busy', true);
		status = snapshot('running', null);
		return null;
	}

	async function run() {
		const stopped = checkStop();
		if (stopped) return record(stopped, true);
		if (conflictingRequest) return record('configuration_conflict', true);
		status = snapshot('running', null);
		try {
			for (const [index, modelId] of ASR_OPERATOR_MODELS.entries()) {
				const evidence = await runOne(createStartupAsrProbe({
					jobManager, modelId, dockerExecutable: asrDocker, report: reportAsr,
				}));
				asr[index] = evidence;
				const stop = stopAfter(evidence);
				if (stop) return stop;
			}
			const evidence = await runOne(createStartupImageUpscaleProbe({
				jobManager, enabled: true, dockerExecutable: imageDocker, report: reportImage,
			}));
			const observed = new Map((evidence.models || []).map(result => [result.model, result]));
			image = Object.freeze({ ...evidence, models: Object.freeze(IMAGE_NOT_RUN.models.map(result => observed.get(result.model) || result)) });
			const stop = stopAfter(evidence);
			if (stop) return stop;
			return record(asr.every(result => result.outcome === 'passed') && image.outcome === 'passed' ? 'passed' : 'incomplete', true);
		} catch {
			await requestStop('cancelled');
			return record('quarantined', false);
		}
	}

	function start() {
		if (enabled && !stopReason && !attempt) {
			deadlineAt = now() + deadlineMs;
			const timer = setTimeout(() => requestStop('timed_out'), deadlineMs);
			timer.unref();
			attempt = Promise.resolve().then(run).finally(() => clearTimeout(timer));
		}
		return attempt;
	}

	function close() {
		const stopping = requestStop('cancelled');
		if (!closePromise) {
			closePromise = Promise.all([stopping, attempt]).then(([confirmed, evidence]) => {
				if (confirmed === false || evidence?.termination_confirmed === false) {
					throw Object.assign(new Error('Media GPU probe shutdown is unconfirmed.'), {
						code: 'MEDIA_OPERATOR_GPU_SHUTDOWN_UNCONFIRMED', termination_confirmed: false,
					});
				}
			});
		}
		return closePromise;
	}

	return { start, close, status: () => status };
}

module.exports = { MEDIA_OPERATOR_PROBE_DEADLINE_MS, createStartupMediaProbeBatch };

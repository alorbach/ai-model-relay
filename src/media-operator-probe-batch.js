'use strict';

const { ASR_OPERATOR_MODELS, createStartupAsrProbe } = require('./asr-legacy-operator-probe');
const { createStartupImageUpscaleProbe } = require('./upscale-image-operator-probe');
const { PROFILES } = require('./upscale-image-models');
const { GPU_SCOPE } = require('./media-operator-gpu-preflight');

const TEST = 'media-gpu-acceptance-batch-v1';
const IMAGE_NOT_RUN = Object.freeze({ outcome: 'not_run',
	models: Object.freeze(Object.keys(PROFILES).map(model => Object.freeze({ model, outcome: 'not_run' }))) });

function createStartupMediaProbeBatch({
	jobManager, enabled, conflictingRequest, isListening, asrDocker, imageDocker, reportAsr, reportImage, report,
}) {
	const asr = ASR_OPERATOR_MODELS.map(model_id => Object.freeze({ model_id, outcome: 'not_run' }));
	let image = IMAGE_NOT_RUN;
	let active, attempt, closePromise, closing = false;
	let status = snapshot(enabled ? 'waiting_for_startup' : 'disabled', null);

	function snapshot(outcome, termination_confirmed) {
		return Object.freeze({ test: TEST, ...GPU_SCOPE, publication_approved: false, outcome, termination_confirmed,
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
		if (evidence.termination_confirmed === true) active = undefined;
		return evidence;
	}

	function stopAfter(evidence) {
		if (evidence.termination_confirmed !== true) return record('quarantined', false);
		if (closing || !isListening() || evidence.outcome === 'cancelled') return record('cancelled', true);
		if (evidence.outcome === 'busy') return record('busy', true);
		status = snapshot('running', null);
		return null;
	}

	async function run() {
		if (closing || !isListening()) return record('cancelled', true);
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
			return record('quarantined', false);
		}
	}

	function start() {
		if (enabled && !closing && !attempt) attempt = Promise.resolve().then(run);
		return attempt;
	}

	function close() {
		closing = true;
		if (!closePromise) {
			closePromise = (async () => {
				const current = active;
				const [stop, result] = await Promise.allSettled([Promise.resolve().then(() => current?.close()), attempt]);
				if (stop.status === 'rejected' || result.status === 'rejected' || result.value?.termination_confirmed === false) {
					throw Object.assign(new Error('Media GPU probe shutdown is unconfirmed.'), {
						code: 'MEDIA_OPERATOR_GPU_SHUTDOWN_UNCONFIRMED', termination_confirmed: false,
					});
				}
			})();
		}
		return closePromise;
	}

	return { start, close, status: () => status };
}

module.exports = { createStartupMediaProbeBatch };

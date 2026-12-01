'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { createStartupAsrProbe } = require('../src/asr-legacy-operator-probe');
const { createAsrSandbox } = require('../src/asr-sandbox');
const { TOKEN_ENV } = require('../src/asr-whisper-evidence');
const { JobManager } = require('../src/job-manager');
const whisper = require('../sandbox/asr/provision-whisper-small/image.receipt.json');
const medium = require('../sandbox/asr/provision-whisper-small/variants/whisper-medium/image.receipt.json');
const large = require('../sandbox/asr/provision-whisper-small/variants/whisper-large-v3/image.receipt.json');
const qwen = require('../sandbox/asr/provision-qwen-06b/image.receipt.json');
const qwenBig = require('../sandbox/asr/provision-qwen-06b/image-17b.receipt.json');
const qwenOverlay = require('../sandbox/asr/qwen-diagnostics/cpu-overlay.receipt.json');
const qwenRetryOverlay = require('../sandbox/asr/qwen-alignment-retry/cpu-overlay.receipt.json');
const qwenEvidenceOverlay = require('../sandbox/asr/qwen-inference-evidence/cpu-overlay.receipt.json');
const whisperOverlay = require('../sandbox/asr/whisper-evidence/cpu-overlay.receipt.json');

const REFERENCE = 'This is a short test. Speech is recognized safely inside a sandbox.';
const transcript = {
	text: REFERENCE, duration: 5.815, language: 'en',
	words: REFERENCE.split(' ').map((word, index) => ({ word, start: index / 4, end: (index + 1) / 4 })),
	segments: [{ text: REFERENCE, start: 0, end: 3 }],
};

function mockDocker({ first = transcript, firstExit, firstRemovalFails = false, cancelRemovalFails = false, finishesBeforeCancel = false, evidence = {} } = {}) {
	const containers = new Map(), calls = [], settings = [];
	const id = 'a'.repeat(64);
	let created = 0;
	function spawn(command, args) {
		const verb = args[3];
		calls.push(args);
		const child = new EventEmitter();
		child.stdin = new PassThrough();
		child.stdout = new PassThrough();
		child.stderr = new PassThrough();
		child.stdin.resume();
		const finish = (output, code = 0) => {
			child.stdout.end(output);
			child.stderr.end();
			child.emit('close', code);
		};
		child.kill = () => { process.nextTick(() => finish(undefined, 1)); return true; };
		process.nextTick(() => {
			if (verb === 'create') {
				const token = args.find(arg => arg.startsWith(TOKEN_ENV + '='))?.split('=')[1];
				containers.set(args[args.indexOf('--name') + 1], { index: ++created, running: false, token,
					image: args.at(-2), status: 'created' });
				finish(id);
				return;
			}
			const name = args.at(-1), container = name === id ? [...containers.values()][0] : containers.get(name);
			if (verb === 'start') {
				container.running = container.index === 1 || !finishesBeforeCancel;
				if (container.index === 1) {
					child.stdin.once('data', frame => settings.push(JSON.parse(frame.subarray(4, 4 + frame.readUInt32BE()))));
					child.stdin.once('finish', () => {
						container.running = false;
						container.status = 'exited';
						container.exitCode = firstExit?.code ?? 0;
						if (firstExit) child.stderr.write('private worker diagnostics');
						finish(firstExit ? undefined : JSON.stringify(first), container.exitCode);
					});
				} else if (container.token) {
					assert.equal(name, id);
					const protocol = evidence.protocol || 'whisper';
					const event = protocol === 'qwen' ? 'forward\n' : 'decoded\n';
					const prefix = `relay-asr-${protocol}-v1 ${container.token} `;
					container.interrupt = () => {
						container.running = false;
						container.status = 'exited';
						container.exitCode = evidence.exitCode ?? 137;
						if (evidence.doneAfterKill) child.stderr.write(prefix + 'finished\n');
						finish(evidence.partialResult ? '{' : undefined, container.exitCode);
					};
					child.stdin.once('finish', () => {
						if (evidence.noMarker || evidence.badToken) {
							if (evidence.badToken) child.stderr.write('relay-asr-whisper-v1 ' + '0'.repeat(32) + ' decoded\n');
							finish(JSON.stringify(first));
						} else if (evidence.completed) {
							child.stderr.write(prefix + event + prefix + 'finished\n');
							finish(JSON.stringify(first));
						} else {
							child.stderr.write('ignored diagnostic\n' + prefix.slice(0, 20));
							child.stderr.write(prefix.slice(20) + event);
						}
					});
				} else if (finishesBeforeCancel) {
					child.stdin.once('finish', () => finish(JSON.stringify(first)));
				}
			} else if (verb === 'inspect') {
				if (name === id) {
					const failure = container.index === 1 ? firstExit : undefined;
					finish(JSON.stringify({ id: evidence.badId || failure?.badId ? 'b'.repeat(64) : id,
						image: evidence.wrongImage || failure?.wrongImage ? whisper.image_id : container.image,
						state: { Running: container.running, Status: container.status, ExitCode: failure?.stateCode ?? container.exitCode ?? 0,
							OOMKilled: evidence.oom === true || failure?.oom === true, Error: failure?.daemonError ?? '' } }));
				} else {
					finish(JSON.stringify({ Running: container.running, Status: container.running ? 'running' : 'exited', ExitCode: 0, OOMKilled: false }));
				}
			} else if (verb === 'kill') {
				assert.deepEqual(args.slice(3), ['kill', '--signal', 'SIGKILL', id]);
				evidence.onKill?.();
				if (evidence.killFailed) { finish('', 1); return; }
				container.interrupt();
				finish(id);
			} else if (verb === 'rm') {
				if (container.index === 1 ? !firstRemovalFails : !cancelRemovalFails) containers.delete(name);
				finish(name);
			} else if (verb === 'ls') {
				const filter = args[args.indexOf('--filter') + 1];
				assert.match(filter, /^name=\^\/relay-asr-[a-f0-9-]+\$$/);
				finish(containers.has(filter.slice('name=^/'.length, -1)) ? 'container-still-present' : '');
			} else finish('', 1);
		});
		return child;
	}
	return { containers, calls, settings, createWorker: options => createAsrSandbox({ ...options, spawn }) };
}

const testProbe = (jobManager, createWorker, modelId = 'whisper-small', report) => createStartupAsrProbe({
	jobManager, createWorker, modelId, report, dockerExecutable: process.execPath,
	gpuPreflight: async () => null,
});

test('accepts only fixed receipt-pinned images and checks running cancellation with the real worker', async () => {
	const pins = [
		['whisper-small', whisper.image_id], ['whisper-medium', medium.image_id], ['whisper-large-v3', large.image_id],
		['qwen3-asr-0.6b', qwen.images.find(image => image.provider === 'qwen-asr').image_id],
		['qwen3-asr-1.7b', qwenBig.image_id],
		['qwen3-forced-aligner-0.6b', qwen.images.find(image => image.provider === 'qwen-aligner').image_id],
	];
	for (const [modelId, imageId] of pins) {
		const manager = new JobManager(), docker = mockDocker();
		const reports = [];
		const probe = testProbe(manager, docker.createWorker, modelId, result => reports.push(result));
		const started = probe.start();
		assert.equal(probe.start(), started);
		const status = await started;
		assert.equal(status.outcome, 'passed');
		assert.equal(status.image_id, imageId);
		assert.equal(status.activation_approved, false);
		assert.equal(status.gpu_scope, 'relay_queue_shared_gpu');
		assert.equal(status.host_exclusivity, 'unverified');
		assert.equal(status.cuda_word_timestamps, true);
		assert.equal(status.observed_running_before_cancel, true);
		assert.equal(status.container_cancelled_and_removed_after_start, true);
		assert.equal(status.inference_cancellation_verified, false);
		assert.equal(status.termination_confirmed, true);
		assert.deepEqual(reports, [status]);
		assert.deepEqual(docker.calls.map(args => args[3]), ['create', 'start', 'inspect', 'rm', 'ls', 'create', 'start', 'inspect', 'rm', 'ls']);
		assert.equal(docker.containers.size, 0);
		for (const args of docker.calls.filter(call => call[3] === 'create')) {
			assert.deepEqual(args.slice(-2), [imageId, '/opt/relay/legacy_asr.py']);
			assert.ok(args.includes('--gpus'));
			assert.deepEqual(args.slice(args.indexOf('--cpu-shares'), args.indexOf('--cpu-shares') + 2), ['--cpu-shares', '128']);
			assert.ok(args.includes('--pull'));
			assert.ok(args.includes('never'));
			assert.ok(!JSON.stringify(args).includes(REFERENCE));
		}
		assert.deepEqual(docker.settings, [{ language: 'en', reference_text: modelId === 'qwen3-forced-aligner-0.6b' ? REFERENCE : '' }]);
		assert.equal(manager.running.size, 0);
		await probe.close();
	}
});

test('disabled, unknown and misconfigured probes enqueue nothing', async () => {
	const manager = new JobManager();
	const createWorker = () => assert.fail('Unexpected worker');
	const disabled = createStartupAsrProbe({ jobManager: manager, createWorker });
	assert.equal(disabled.status().outcome, 'disabled');
	assert.equal(disabled.start(), undefined);
	for (const model of ['sha256:' + 'a'.repeat(64), 'toString', 'whisper-small\n']) {
		assert.equal((await testProbe(manager, createWorker, model).start()).outcome, 'unknown_model');
	}
	const misconfigured = createStartupAsrProbe({ jobManager: manager, modelId: 'whisper-small',
		dockerExecutable: 'docker', createWorker, gpuPreflight: () => assert.fail('Unexpected GPU preflight') });
	assert.equal((await misconfigured.start()).outcome, 'configuration_required');
	assert.equal(manager.nextId, 1);
});

test('refuses startup when the shared GPU lane is occupied', async () => {
	const manager = new JobManager(), docker = mockDocker();
	let release;
	const existing = manager.enqueue({ provider: 'local-asr' }, () => new Promise(resolve => { release = resolve; }));
	const probe = testProbe(manager, docker.createWorker);
	const started = probe.start();
	assert.equal(probe.status().outcome, 'busy');
	assert.equal(docker.calls.length, 0);
	await probe.close();
	assert.equal((await started).outcome, 'busy');
	assert.equal(manager.running.get(existing.id).cancelled, false);
	release({ success: true, termination_confirmed: true });
	await existing.promise;
	assert.equal(docker.calls.length, 0);
});

test('rechecks GPU availability between inference and the cancellation fixture', async () => {
	const manager = new JobManager(), docker = mockDocker();
	let checks = 0;
	const probe = createStartupAsrProbe({ jobManager: manager, createWorker: docker.createWorker,
		modelId: 'whisper-small', dockerExecutable: process.execPath, gpuPreflight({ minimumFreeMiB }) {
			assert.equal(minimumFreeMiB, 3072);
			assert.equal(manager.running.size, 1);
			if (++checks === 1) return null;
			return { success: false, code: 'operator_gpu_device_active', termination_confirmed: true };
		} });
	const evidence = await probe.start();
	assert.equal(evidence.outcome, 'preflight_failed');
	assert.equal(evidence.code, 'operator_gpu_device_active');
	assert.equal(evidence.cuda_word_timestamps, true);
	assert.equal(evidence.observed_running_before_cancel, false);
	assert.equal(docker.calls.filter(args => args[3] === 'create').length, 1);
	assert.equal(docker.containers.size, 0);
});

test('rejects unusable timestamps and never attempts cancellation after inference failure', async () => {
	const manager = new JobManager(), docker = mockDocker({ first: { ...transcript, words: [{ word: 'This', start: 0, end: 0 }] } });
	const probe = testProbe(manager, docker.createWorker);
	const status = await probe.start();
	assert.equal(status.outcome, 'inference_failed');
	assert.equal(status.failure_reason, 'word_timing_invalid');
	assert.equal(status.termination_confirmed, true);
	assert.equal(status.cuda_word_timestamps, false);
	assert.equal(docker.calls.filter(args => args[3] === 'create').length, 1);
	assert.equal(docker.containers.size, 0);
});

test('operator receipts classify failures without copying worker output', async () => {
	const privateValue = 'fixture-only-raw-value';
	const referenceResult = { success: true, backend: 'cuda', ...transcript, termination_confirmed: true };
	for (const [changes, reason, sandboxCode] of [
		[{ success: false, code: 'asr_timeout' }, 'worker_failed', 'asr_timeout'],
		[{ success: false, code: privateValue }, 'worker_failed', undefined],
		[{ backend: privateValue }, 'backend_not_cuda'],
		[{ language: privateValue }, 'language_mismatch'],
		[{ duration: 7 }, 'duration_mismatch'],
		[{ text: privateValue }, 'transcript_mismatch'],
		[{ words: [] }, 'words_missing'],
		[{ words: [{ word: privateValue, start: 0, end: 0.1 }] }, 'word_coverage_mismatch'],
	]) {
		const manager = new JobManager();
		let runs = 0;
		const probe = testProbe(manager, () => ({ run() {
			runs++;
			return { ...referenceResult, ...changes };
		} }));
		const status = await probe.start();
		assert.equal(status.outcome, 'inference_failed');
		assert.equal(status.failure_reason, reason);
		assert.equal(status.sandbox_code, sandboxCode);
		assert.equal(status.word_coverage, undefined);
		assert.equal(status.termination_confirmed, true);
		assert.equal(runs, 1);
		assert.ok(!JSON.stringify(status).includes(privateValue));
		assert.ok(!JSON.stringify(status).includes(REFERENCE));
	}
});

test('Qwen diagnostic coverage reports only counts and boundary equivalence while still rejecting mismatches', async () => {
	const words = transcript.words;
	const timings = (prefix, changed, suffix) => [...words.slice(0, prefix), ...changed, ...words.slice(suffix)];
	const omitted = timings(2, [], 3);
	const combined = timings(0, [{ ...words[0], word: `${words[0].word}${words[1].word}`, end: words[1].end }], 2);
	const unexpected = 'fixtureonlyunknowntoken';
	const substituted = timings(2, [{ ...words[2], word: unexpected }], 3);
	for (const [actual, tokenCount, sameSequence] of [[omitted, 11, false], [combined, 11, true], [substituted, 12, false]]) {
		const docker = mockDocker({ first: { ...transcript, words: actual } });
		const receipt = await testProbe(new JobManager(), docker.createWorker, 'qwen-diagnostics:qwen3-asr-0.6b').start();
		assert.equal(receipt.outcome, 'inference_failed');
		assert.equal(receipt.failure_reason, 'word_coverage_mismatch');
		assert.deepEqual(receipt.word_coverage, { reference_tokens: 12, timed_tokens: tokenCount,
			timing_entries: actual.length, same_alphanumeric_sequence: sameSequence });
		assert.equal(receipt.cuda_word_timestamps, false);
		assert.equal(receipt.activation_approved, false);
		assert.ok(!JSON.stringify(receipt).includes(unexpected));
		assert.ok(!JSON.stringify(receipt).includes(REFERENCE));
	}
});

test('operator receipts distinguish verified worker and Docker OOM exits without raw errors', async () => {
	for (const [firstExit, code] of [
		[{ code: 1 }, 'asr_worker_exit_failed'],
		[{ code: 137, oom: true }, 'asr_container_out_of_memory'],
		[{ code: 23 }, 'asr_worker_exit_failed'],
		[{ code: 1, stateCode: 23 }, 'asr_failed'],
		[{ code: 1, wrongImage: true }, 'asr_failed'],
		[{ code: 1, badId: true }, 'asr_failed'],
		[{ code: 1, daemonError: 'private daemon diagnostics' }, 'asr_failed'],
	]) {
		const manager = new JobManager(), docker = mockDocker({ firstExit });
		const receipt = await testProbe(manager, docker.createWorker, 'qwen3-asr-0.6b').start();
		assert.equal(receipt.outcome, 'inference_failed');
		assert.equal(receipt.sandbox_code, code);
		assert.equal(receipt.termination_confirmed, true);
		assert.ok(!JSON.stringify(receipt).includes('private'));
		assert.deepEqual(docker.calls.map(args => args[3]), ['create', 'start', 'inspect', 'rm', 'ls']);
		assert.equal(docker.containers.size, 0);
	}
});

test('explicit Qwen diagnostics uses each CPU-verified pin and only one queued inference', async () => {
	const pinned = [...qwenOverlay.images, ...qwenRetryOverlay.images.map(image => ({ ...image, retry: true }))];
	for (const { model_id: modelId, image_id: imageId, parent_image_id: parent, retry } of pinned) {
		const manager = new JobManager(), docker = mockDocker();
		let preflights = 0;
		const selector = `qwen-diagnostics:${modelId}${retry ? ':alignment-retry' : ''}`;
		const probe = createStartupAsrProbe({ jobManager: manager, modelId: selector,
			dockerExecutable: process.execPath, createWorker: docker.createWorker,
			gpuPreflight({ minimumFreeMiB }) {
				preflights++;
				assert.equal(minimumFreeMiB, modelId === 'qwen3-asr-1.7b' ? 11024 : 7024);
				assert.equal(manager.running.size, 1);
				assert.equal(manager.running.values().next().value.resource, 'gpu');
				return null;
			} });
		const receipt = await probe.start();
		assert.equal(receipt.outcome, 'passed');
		assert.equal(receipt.probe_mode, 'qwen_diagnostics');
		assert.equal(receipt.alignment_retry, retry);
		assert.equal(receipt.model_id, modelId);
		assert.equal(receipt.image_id, imageId);
		assert.equal(receipt.parent_image_id, parent);
		assert.equal(receipt.activation_approved, false);
		assert.equal(receipt.cuda_word_timestamps, true);
		assert.equal(receipt.observed_running_before_cancel, false);
		assert.equal(receipt.container_cancelled_and_removed_after_start, false);
		assert.equal(receipt.inference_cancellation_verified, false);
		assert.equal(receipt.termination_confirmed, true);
		assert.equal(preflights, 1);
		assert.deepEqual(docker.settings, [{ language: 'en', reference_text: modelId === 'qwen3-forced-aligner-0.6b' ? REFERENCE : '' }]);
		assert.deepEqual(docker.calls.map(args => args[3]), ['create', 'start', 'inspect', 'rm', 'ls']);
		assert.deepEqual(docker.calls[0].slice(-2), [imageId, '/opt/relay/legacy_asr.py']);
		assert.equal(docker.containers.size, 0);
	}
});

test('Qwen alignment retry refuses unsupported models and a different diagnostics parent', async () => {
	const model = 'qwen3-asr-0.6b';
	const baseline = qwenOverlay.images.find(image => image.model_id === model);
	const wrongDiagnostics = { [model]: { ...baseline, image_id: `sha256:${'b'.repeat(64)}` } };
	for (const id of ['qwen3-asr-1.7b', model]) {
		const manager = new JobManager();
		const probe = createStartupAsrProbe({ jobManager: manager, modelId: `qwen-diagnostics:${id}:alignment-retry`,
			dockerExecutable: process.execPath, qwenDiagnosticImages: id === model ? wrongDiagnostics : undefined,
			gpuPreflight: () => assert.fail('Unexpected GPU preflight'), createWorker: () => assert.fail('Unexpected worker') });
		const receipt = await probe.start();
		assert.equal(receipt.outcome, 'diagnostic_image_unavailable');
		assert.equal(receipt.image_id, null);
		assert.equal(manager.nextId, 1);
	}
});

test('Qwen evidence requires pinned retry ancestry and interrupts the owner job after CUDA progress', async () => {
	for (const { model_id: id, image_id: image, parent_image_id: parent } of qwenEvidenceOverlay.images) {
		const modelId = `qwen-evidence:${id}`;
		const docker = mockDocker({ evidence: { protocol: 'qwen' } });
		const manager = new JobManager();
		const setup = { jobManager: manager, modelId, dockerExecutable: process.execPath,
			createWorker: docker.createWorker, gpuPreflight: async () => null };
		assert.equal((await createStartupAsrProbe({ ...setup, qwenInferenceImages: {} }).start()).outcome, 'diagnostic_image_unavailable');
		assert.equal(manager.nextId, 1);
		const status = await createStartupAsrProbe(setup).start();
		assert.equal(status.outcome, 'passed');
		assert.equal(status.probe_mode, 'qwen_inference_cancellation');
		assert.equal(status.image_id, image);
		assert.equal(status.parent_image_id, parent);
		assert.equal(status.cancellation_fixture_sha256, status.fixture_sha256);
		assert.equal(status.cuda_word_timestamps, true);
		assert.equal(status.inference_cancellation_verified, true);
		assert.equal(status.termination_confirmed, true);
		assert.equal(status.activation_approved, false);
		assert.equal(docker.containers.size, 0);
		assert.deepEqual(docker.calls.map(args => args[3]), [
			'create', 'start', 'inspect', 'rm', 'ls', 'create', 'inspect', 'start', 'kill', 'inspect', 'rm', 'ls',
		]);
		assert.ok(!docker.calls[0].some(arg => arg.startsWith(TOKEN_ENV + '=')));
		assert.match(docker.calls[5].find(arg => arg.startsWith(TOKEN_ENV + '=')), /^[A-Z_]+=[0-9a-f]{32}$/);
	}
});

test('Qwen diagnostic stage exits report a fixed code for the pinned child', async () => {
	const modelId = 'qwen3-forced-aligner-0.6b';
	const expected = qwenOverlay.images.find(image => image.model_id === modelId);
	const docker = mockDocker({ firstExit: { code: 23 } });
	const receipt = await testProbe(new JobManager(), docker.createWorker, `qwen-diagnostics:${modelId}`).start();
	assert.equal(receipt.outcome, 'inference_failed');
	assert.equal(receipt.failure_reason, 'worker_failed');
	assert.equal(receipt.sandbox_code, 'asr_qwen_model_load_failed');
	assert.equal(receipt.image_id, expected.image_id);
	assert.equal(receipt.parent_image_id, expected.parent_image_id);
	assert.equal(receipt.activation_approved, false);
	assert.ok(!JSON.stringify(receipt).includes('private'));
	assert.equal(docker.containers.size, 0);
});

test('Qwen diagnostics refuses unknown selectors and bad pins before touching Docker', async () => {
	const modelId = 'qwen3-forced-aligner-0.6b';
	const { parent_image_id: parent, image_id: child } = qwenOverlay.images.find(image => image.model_id === modelId);
	for (const [model, pin, outcome] of [
		['whisper-small', null, 'unknown_model'], ['', null, 'unknown_model'], ['constructor', null, 'unknown_model'],
		[modelId, null, 'diagnostic_image_unavailable'],
		[modelId, { parent_image_id: whisper.image_id, image_id: child }, 'diagnostic_image_unavailable'],
		[modelId, { parent_image_id: parent, image_id: parent }, 'diagnostic_image_unavailable'],
	]) {
		const manager = new JobManager();
		const probe = createStartupAsrProbe({ jobManager: manager, modelId: `qwen-diagnostics:${model}`,
			dockerExecutable: process.execPath, gpuPreflight: () => assert.fail('Unexpected GPU preflight'),
			createWorker: () => assert.fail('Unexpected worker'), qwenDiagnosticImages: { [modelId]: pin } });
		const receipt = await probe.start();
		assert.equal(receipt.outcome, outcome);
		assert.equal(receipt.image_id, null);
		assert.equal(receipt.termination_confirmed, true);
		assert.equal(manager.nextId, 1);
	}
});

test('Qwen diagnostics keeps the capacity gate and quarantines unconfirmed first-worker cleanup', async () => {
	const modelId = 'qwen-diagnostics:qwen3-asr-1.7b';
	const capacity = createStartupAsrProbe({ jobManager: new JobManager(), modelId, dockerExecutable: process.execPath,
		createWorker: () => assert.fail('Capacity refusal cannot start a worker'), gpuPreflight: () => ({
			success: false, code: 'operator_gpu_vram_insufficient', termination_confirmed: true,
		}) });
	const refused = await capacity.start();
	assert.equal(refused.outcome, 'preflight_failed');
	assert.equal(refused.code, 'operator_gpu_vram_insufficient');
	const manager = new JobManager(), docker = mockDocker({ firstExit: { code: 25 }, firstRemovalFails: true });
	const probe = testProbe(manager, docker.createWorker, modelId);
	const receipt = await probe.start();
	assert.equal(receipt.outcome, 'quarantined');
	assert.equal(receipt.sandbox_code, undefined);
	assert.equal(receipt.termination_confirmed, false);
	assert.equal(manager.running.values().next().value.status, 'quarantined');
	await assert.rejects(probe.close(), { code: 'ASR_OPERATOR_GPU_SHUTDOWN_UNCONFIRMED' });
});

test('missing worker timestamps preserve the classified operator verifier code', async () => {
	const manager = new JobManager(), docker = mockDocker({ first: { ...transcript, words: [] } });
	const status = await testProbe(manager, docker.createWorker).start();
	assert.equal(status.outcome, 'inference_failed');
	assert.equal(status.failure_reason, 'worker_failed');
	assert.equal(status.sandbox_code, 'asr_word_timestamps_missing');
	assert.equal(status.termination_confirmed, true);
	assert.equal(docker.containers.size, 0);
});

test('quarantines the shared GPU lane if the cancelled container is still present despite successful rm', async () => {
	const manager = new JobManager(), docker = mockDocker({ cancelRemovalFails: true });
	const probe = testProbe(manager, docker.createWorker);
	const status = await probe.start();
	assert.equal(status.outcome, 'quarantined');
	assert.equal(status.observed_running_before_cancel, true);
	assert.equal(status.container_cancelled_and_removed_after_start, false);
	assert.equal(status.inference_cancellation_verified, false);
	assert.equal(status.termination_confirmed, false);
	assert.equal(docker.containers.size, 1);
	assert.equal(manager.running.values().next().value.status, 'quarantined');
	await assert.rejects(probe.close(), { code: 'ASR_OPERATOR_GPU_SHUTDOWN_UNCONFIRMED' });
});

test('requires observed container startup and cancellation even if the second run exits successfully', async () => {
	const manager = new JobManager(), docker = mockDocker({ finishesBeforeCancel: true });
	const status = await testProbe(manager, docker.createWorker).start();
	assert.equal(status.outcome, 'cancellation_failed');
	assert.equal(status.cuda_word_timestamps, true);
	assert.equal(status.observed_running_before_cancel, false);
	assert.equal(status.container_cancelled_and_removed_after_start, false);
	assert.equal(status.inference_cancellation_verified, false);
	assert.equal(status.termination_confirmed, true);
	assert.equal(docker.containers.size, 0);
});

const childImageId = 'sha256:' + '7'.repeat(64);
const reviewedWhisper = { 'whisper-small': { image_id: childImageId, parent_image_id: whisper.image_id } };
const testEvidenceProbe = (jobManager, createWorker, whisperEvidenceImages = reviewedWhisper) =>
	createStartupAsrProbe({ jobManager, createWorker, modelId: 'whisper-evidence:whisper-small', whisperEvidenceImages,
		dockerExecutable: process.execPath, gpuPreflight: async () => null });

test('explicit Whisper evidence selectors use only the CPU-reviewed child pins', async () => {
	for (const record of whisperOverlay.images) {
		const docker = mockDocker();
		const probe = createStartupAsrProbe({ jobManager: new JobManager(), createWorker: docker.createWorker,
			modelId: `whisper-evidence:${record.model_id}`, dockerExecutable: process.execPath, gpuPreflight: async () => null });
		const status = await probe.start();
		assert.equal(status.outcome, 'passed');
		assert.equal(status.probe_mode, 'whisper_inference_cancellation');
		assert.equal(status.image_id, record.image_id);
		assert.equal(status.parent_image_id, record.parent_image_id);
		assert.equal(status.activation_approved, false);
		assert.equal(status.inference_cancellation_verified, true);
	}
	const docker = mockDocker();
	const unsupported = createStartupAsrProbe({ jobManager: new JobManager(), createWorker: docker.createWorker,
		modelId: 'whisper-evidence:whisper-large-v3', dockerExecutable: process.execPath, gpuPreflight: async () => null });
	assert.equal((await unsupported.start()).outcome, 'diagnostic_image_unavailable');
	assert.equal(docker.calls.length, 0);
});

test('confirms owner-bound cancellation after decoded speech and holds the shared GPU lane through removal', async () => {
	const manager = new JobManager();
	let queued, nextRan = false;
	const docker = mockDocker({ evidence: { onKill() {
		assert.equal(manager.running.values().next().value.status, 'cancelling');
		queued = manager.enqueue({ provider: 'local-asr', resource: 'gpu' }, () => {
			assert.equal(docker.containers.size, 0);
			nextRan = true;
			return { success: true, termination_confirmed: true };
		});
		assert.equal(manager.queue.length, 1);
		assert.equal(nextRan, false);
	} } });
	const status = await testEvidenceProbe(manager, docker.createWorker).start();
	assert.equal(status.outcome, 'passed');
	assert.equal(status.image_id, childImageId);
	assert.equal(status.parent_image_id, whisper.image_id);
	assert.match(status.cancellation_fixture_sha256, /^[0-9a-f]{64}$/);
	assert.equal(status.cuda_word_timestamps, true);
	assert.equal(status.inference_cancellation_verified, true);
	assert.equal(status.termination_confirmed, true);
	assert.equal(status.activation_approved, false);
	await queued.promise;
	assert.equal(nextRan, true);
	assert.deepEqual(docker.calls.map(args => args[3]), [
		'create', 'start', 'inspect', 'rm', 'ls',
		'create', 'inspect', 'start', 'kill', 'inspect', 'rm', 'ls',
	]);
	const tokenArg = docker.calls[5].find(arg => arg.startsWith(TOKEN_ENV + '='));
	assert.match(tokenArg, /^[A-Z_]+=[0-9a-f]{32}$/);
	assert.ok(!JSON.stringify(status).includes(tokenArg.split('=')[1]));
});

test('refuses inference evidence on missing, stale, completed, mismatched and unconfirmed observations', async t => {
	for (const scenario of ['noMarker', 'badToken', 'completed', 'badId', 'wrongImage', 'doneAfterKill', 'oom',
		'partialResult', 'killFailed', 'normalExit']) {
		await t.test(scenario, async () => {
			const docker = mockDocker({ evidence: scenario === 'normalExit' ? { exitCode: 0 } : { [scenario]: true } });
			const manager = new JobManager();
			const status = await testEvidenceProbe(manager, docker.createWorker).start();
			assert.equal(status.outcome, 'cancellation_failed');
			assert.equal(status.inference_cancellation_verified, false);
			assert.equal(status.termination_confirmed, true);
			assert.equal(docker.containers.size, 0);
			if (['noMarker', 'badToken', 'completed', 'badId', 'wrongImage'].includes(scenario)) {
				assert.equal(docker.calls.some(args => args[3] === 'kill'), false);
			}
		});
	}
});

test('does not trust an overlay mapping unless it names the fixed parent and a distinct immutable child image', async () => {
	for (const pin of [
		{ image_id: childImageId, parent_image_id: medium.image_id },
		{ image_id: whisper.image_id, parent_image_id: whisper.image_id },
		{ image_id: childImageId + '\n', parent_image_id: whisper.image_id },
	]) {
		const docker = mockDocker();
		const status = await testEvidenceProbe(new JobManager(), docker.createWorker, { 'whisper-small': pin }).start();
		assert.equal(status.outcome, 'diagnostic_image_unavailable');
		assert.equal(status.image_id, null);
		assert.equal(status.inference_cancellation_verified, false);
		assert.equal(docker.calls.length, 0);
		assert.equal(docker.calls.some(args => args[3] === 'kill'), false);
	}
});

test('keeps the GPU lane quarantined if the evidence container survives removal', async () => {
	const docker = mockDocker({ cancelRemovalFails: true });
	const manager = new JobManager();
	const probe = testEvidenceProbe(manager, docker.createWorker);
	const status = await probe.start();
	assert.equal(status.outcome, 'quarantined');
	assert.equal(status.inference_cancellation_verified, false);
	assert.equal(status.termination_confirmed, false);
	assert.equal(manager.running.values().next().value.status, 'quarantined');
	await assert.rejects(probe.close(), { code: 'ASR_OPERATOR_GPU_SHUTDOWN_UNCONFIRMED' });
});

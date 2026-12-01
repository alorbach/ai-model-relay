'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { createStartupAsrProbe } = require('../src/asr-legacy-operator-probe');
const { createAsrSandbox } = require('../src/asr-sandbox');
const { JobManager } = require('../src/job-manager');
const whisper = require('../sandbox/asr/provision-whisper-small/image.receipt.json');
const medium = require('../sandbox/asr/provision-whisper-small/variants/whisper-medium/image.receipt.json');
const large = require('../sandbox/asr/provision-whisper-small/variants/whisper-large-v3/image.receipt.json');
const qwen = require('../sandbox/asr/provision-qwen-06b/image.receipt.json');
const qwenBig = require('../sandbox/asr/provision-qwen-06b/image-17b.receipt.json');

const REFERENCE = 'This is a short test. Speech is recognized safely inside a sandbox.';
const transcript = {
	text: REFERENCE, duration: 5.815, language: 'en',
	words: REFERENCE.split(' ').map((word, index) => ({ word, start: index / 4, end: (index + 1) / 4 })),
	segments: [{ text: REFERENCE, start: 0, end: 3 }],
};

function mockDocker({ first = transcript, cancelRemovalFails = false, finishesBeforeCancel = false } = {}) {
	const containers = new Map(), calls = [], settings = [];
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
				containers.set(args[args.indexOf('--name') + 1], { index: ++created, running: false });
				finish('a'.repeat(64));
				return;
			}
			const name = args.at(-1), container = containers.get(name);
			if (verb === 'start') {
				container.running = container.index === 1 || !finishesBeforeCancel;
				if (container.index === 1) {
					child.stdin.once('data', frame => settings.push(JSON.parse(frame.subarray(4, 4 + frame.readUInt32BE()))));
					child.stdin.once('finish', () => { container.running = false; finish(JSON.stringify(first)); });
				} else if (finishesBeforeCancel) {
					child.stdin.once('finish', () => finish(JSON.stringify(first)));
				}
			} else if (verb === 'inspect') {
				finish(JSON.stringify({ Running: container.running, Status: container.running ? 'running' : 'exited', ExitCode: 0, OOMKilled: false }));
			} else if (verb === 'rm') {
				if (!cancelRemovalFails || container.index === 1) containers.delete(name);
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
		assert.equal(status.termination_confirmed, true);
		assert.equal(runs, 1);
		assert.ok(!JSON.stringify(status).includes(privateValue));
		assert.ok(!JSON.stringify(status).includes(REFERENCE));
	}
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

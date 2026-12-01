'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { after, test } = require('node:test');
const { OPERATOR_ASR_GPU_PROBE_ENV, OPERATOR_IMAGE_UPSCALE_GPU_PROBE_ENV, OPERATOR_MEDIA_GPU_PROBES_ENV } = require('../src/media-operator-probe-config');

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-media-probes-test-'));
process.env.AI_MODEL_RELAY_STATE_DIR = stateDir;
process.env.TMPDIR = process.env.TEMP = process.env.TMP = stateDir;
process.env.ALORBACH_CODEX_BRIDGE_PORT = '0';
fs.writeFileSync(path.join(stateDir, 'state.json'), '{}');
after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const startupOptions = { backgroundRefresh: false, operatorRemotionGpuProbe: false, persistPairingFailures: false,
	asrSandbox: {}, imageUpscaleSandbox: {} };
const serverPath = require.resolve('../src/server');

function imagePreflightDocker(_executable, args) {
	const command = args.slice(2, 4).join(' ');
	assert.ok(['image inspect', 'container ls'].includes(command));
	const child = new EventEmitter();
	child.stdin = new PassThrough();
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.kill = () => assert.fail('Unexpected kill');
	setImmediate(() => {
		child.stdout.end(command === 'image inspect' ? args[4] : '');
		child.stderr.end();
		child.emit('close', 0);
	});
	return child;
}

test('only explicit local media startup requests are recorded and public status stays closed', async t => {
	delete process.env[OPERATOR_ASR_GPU_PROBE_ENV];
	delete process.env[OPERATOR_IMAGE_UPSCALE_GPU_PROBE_ENV];
	delete process.env[OPERATOR_MEDIA_GPU_PROBES_ENV];
	const { startServer } = require(serverPath);
	const cold = await startServer(startupOptions);
	t.after(() => cold.server.prepareShutdown());
	assert.equal(cold.server.operatorAsrProbeStatus().outcome, 'disabled');
	assert.equal(cold.server.operatorImageUpscaleProbeStatus().outcome, 'disabled');
	assert.equal(cold.server.operatorMediaProbeBatchStatus().outcome, 'disabled');
	await cold.server.prepareShutdown();

	process.env[OPERATOR_ASR_GPU_PROBE_ENV] = 'qwen-diagnostics:qwen3-asr-0.6b';
	process.env[OPERATOR_IMAGE_UPSCALE_GPU_PROBE_ENV] = 'true';
	const loose = await startServer(startupOptions);
	t.after(() => loose.server.prepareShutdown());
	assert.equal(loose.server.operatorAsrProbeStatus().outcome, 'configuration_required');
	assert.equal(loose.server.operatorAsrProbeStatus().probe_mode, 'qwen_diagnostics');
	assert.equal(loose.server.operatorAsrProbeStatus().model_id, 'qwen3-asr-0.6b');
	assert.equal(loose.server.operatorImageUpscaleProbeStatus().outcome, 'disabled');
	await loose.server.prepareShutdown();

	process.env[OPERATOR_IMAGE_UPSCALE_GPU_PROBE_ENV] = '1';
	const { server, port } = await startServer(startupOptions);
	t.after(() => server.prepareShutdown());
	assert.equal(server.operatorAsrProbeStatus().outcome, 'configuration_required');
	assert.equal(server.operatorAsrProbeStatus().activation_approved, false);
	assert.equal(server.operatorImageUpscaleProbeStatus().outcome, 'configuration_required');
	assert.equal(server.operatorImageUpscaleProbeStatus().publication_approved, false);
	assert.equal(server.jobManager.nextId, 1);
	const reply = await fetch(`http://127.0.0.1:${port}/v1/capabilities`, { signal: AbortSignal.timeout(5000) });
	assert.equal(reply.status, 200);
	assert.doesNotMatch(await reply.text(), /relay_queue_shared_gpu|asr-legacy-cuda|image-upscale-cuda-models-v1|qwen_diagnostics/);
	const status = await fetch(`http://127.0.0.1:${port}/v1/status`, { signal: AbortSignal.timeout(5000) });
	assert.equal(status.status, 503); // Providers have not refreshed in this fixture.
	assert.doesNotMatch(await status.text(), /relay_queue_shared_gpu|asr-legacy-cuda|image-upscale-cuda-models-v1|qwen_diagnostics/);
	await server.prepareShutdown();
});

for (const fixture of [
	{
		module: require('../src/asr-legacy-operator-probe'),
		factory: 'createStartupAsrProbe',
		status: 'operatorAsrProbeStatus',
		options: { operatorAsrGpuProbe: 'whisper-small', asrSandbox: { dockerExecutable: process.execPath } },
		shutdownError: 'ASR_OPERATOR_GPU_SHUTDOWN_UNCONFIRMED',
	},
	{
		module: require('../src/upscale-image-operator-probe'),
		factory: 'createStartupImageUpscaleProbe',
		status: 'operatorImageUpscaleProbeStatus',
		options: { operatorImageUpscaleGpuProbe: true, imageUpscaleSandbox: { dockerExecutable: process.execPath } },
		spawn: imagePreflightDocker,
		shutdownError: 'IMAGE_UPSCALE_OPERATOR_GPU_SHUTDOWN_UNCONFIRMED',
	},
]) {
	test(`${fixture.factory} uses the server queue and unconfirmed termination prevents shutdown readiness`, { timeout: 10000 }, async t => {
		const factory = fixture.module[fixture.factory];
		let manager;
		let signalEntered;
		const enteredMaintenance = new Promise(resolve => { signalEntered = resolve; });
		t.mock.method(fixture.module, fixture.factory, options => {
			manager = options.jobManager;
			assert.equal(options.gpuPreflight, undefined);
			// Substitute a test-only preflight that reports uncertain termination
			// on shutdown. It never invokes the Docker worker.
			return factory({ ...options, spawn: fixture.spawn, gpuPreflight: ({ signal }) => new Promise(resolve => {
				const abort = () => resolve({ success: false, termination_confirmed: false });
				if (signal.aborted) abort();
				else signal.addEventListener('abort', abort, { once: true });
				signalEntered();
			}) });
		});
		delete require.cache[serverPath];
		const { startServer } = require(serverPath);
		const { server } = await startServer({
			...startupOptions, operatorAsrGpuProbe: false, operatorImageUpscaleGpuProbe: false, ...fixture.options,
		});
		const unconfirmed = { code: fixture.shutdownError, termination_confirmed: false };
		t.after(() => assert.rejects(server.prepareShutdown(), unconfirmed));
		await enteredMaintenance;
		assert.equal(manager, server.jobManager);
		assert.equal(manager.running.size, 1);
		const reservation = manager.running.values().next().value;
		assert.equal(reservation.resource, 'gpu');
		assert.equal(manager.cancel(reservation.id), false);
		await assert.rejects(server.prepareShutdown(), unconfirmed);
		await assert.rejects(server.waitForCleanup(), unconfirmed);
		assert.equal(server.listening, false);
		assert.equal(server[fixture.status]().outcome, 'quarantined');
		assert.equal(manager.running.get(reservation.id).status, 'quarantined');
	});
}

const asrProbeModule = require('../src/asr-legacy-operator-probe');
const imageProbeModule = require('../src/upscale-image-operator-probe');
const fixedAsrPlan = ['whisper-small', 'whisper-medium', 'whisper-large-v3', 'qwen3-asr-0.6b',
	'qwen3-asr-1.7b', 'qwen3-forced-aligner-0.6b'];
const noIndividualRequests = { operatorAsrGpuProbe: false, operatorImageUpscaleGpuProbe: false };

function loadBatchServer() {
	delete require.cache[serverPath];
	delete require.cache[require.resolve('../src/media-operator-probe-batch')];
	return require(serverPath);
}

async function finishedBatch(server) {
	for (let attempt = 0; attempt < 100; attempt++) {
		const evidence = server.operatorMediaProbeBatchStatus();
		if (!['running', 'waiting_for_startup'].includes(evidence.outcome)) return evidence;
		await delay(10);
	}
	throw new Error('Media probe batch did not produce an outcome');
}

test('one local batch runs the fixed ASR list and image preflight serially on one server queue', async t => {
	delete process.env[OPERATOR_MEDIA_GPU_PROBES_ENV];
	t.after(() => { delete process.env[OPERATOR_MEDIA_GPU_PROBES_ENV]; });
	const seen = [];
	const asrFactory = asrProbeModule.createStartupAsrProbe, imageFactory = imageProbeModule.createStartupImageUpscaleProbe;
	const capacityRefusal = { success: false, code: 'operator_gpu_vram_insufficient', termination_confirmed: true };
	t.mock.method(asrProbeModule, 'createStartupAsrProbe', options => asrFactory({ ...options,
		createWorker: () => assert.fail('Refused fixture cannot start a worker'),
		gpuPreflight: () => {
			seen.push({ manager: options.jobManager, model: options.modelId, running: options.jobManager.running.size });
			return capacityRefusal;
		} }));
	t.mock.method(imageProbeModule, 'createStartupImageUpscaleProbe', options => imageFactory({ ...options,
		spawn: imagePreflightDocker, gpuPreflight: () => {
			seen.push({ manager: options.jobManager, model: 'image', running: options.jobManager.running.size });
			return capacityRefusal;
		} }));
	const { startServer } = loadBatchServer();
	process.env[OPERATOR_MEDIA_GPU_PROBES_ENV] = 'true';
	const loose = await startServer({ ...startupOptions, ...noIndividualRequests });
	t.after(() => loose.server.prepareShutdown());
	assert.equal(loose.server.operatorMediaProbeBatchStatus().outcome, 'disabled');
	await loose.server.prepareShutdown();
	process.env[OPERATOR_MEDIA_GPU_PROBES_ENV] = '1';
	const { server, port } = await startServer({ ...startupOptions, ...noIndividualRequests,
		asrSandbox: { dockerExecutable: process.execPath }, imageUpscaleSandbox: { dockerExecutable: process.execPath } });
	t.after(() => server.prepareShutdown());
	const evidence = await finishedBatch(server);
	assert.equal(evidence.outcome, 'incomplete');
	assert.equal(evidence.termination_confirmed, true);
	assert.equal(evidence.publication_approved, false);
	assert.equal(evidence.host_exclusivity, 'unverified');
	assert.equal(evidence.deadline_ms, 40 * 60 * 1000);
	assert.deepEqual(seen.map(entry => entry.model), [...fixedAsrPlan, 'image']);
	assert.ok(seen.every(entry => entry.manager === server.jobManager && entry.running === 1));
	assert.deepEqual(evidence.asr.map(result => result.model_id), fixedAsrPlan);
	assert.ok(evidence.asr.every(result => result.outcome === 'preflight_failed' && result.code === capacityRefusal.code));
	assert.equal(evidence.image_upscale.models[0].outcome, 'preflight_failed');
	assert.ok(evidence.image_upscale.models.slice(1).every(result => result.outcome === 'not_run'));
	assert.equal(server.jobManager.running.size, 0);
	server.emit('listening');
	assert.equal(seen.length, 7);
	const reply = await fetch(`http://127.0.0.1:${port}/v1/capabilities`, { signal: AbortSignal.timeout(5000) });
	assert.doesNotMatch(await reply.text(), /media-gpu-acceptance-batch-v1|operator_gpu_vram_insufficient/);
});

test('a concurrent individual request prevents the media batch and the single startup probe', async t => {
	const { startServer } = loadBatchServer();
	const { server } = await startServer({ ...startupOptions, ...noIndividualRequests, operatorMediaGpuProbes: true,
		operatorAsrGpuProbe: 'whisper-small' });
	t.after(() => server.prepareShutdown());
	const evidence = await finishedBatch(server);
	assert.equal(evidence.outcome, 'configuration_conflict');
	assert.equal(server.operatorAsrProbeStatus().outcome, 'waiting_for_startup');
	assert.ok(evidence.asr.every(result => result.outcome === 'not_run'));
	assert.equal(server.jobManager.nextId, 1);
});

for (const confirmed of [true, false]) {
	test(`batch stops after the active reservation on shutdown (confirmed: ${confirmed})`, { timeout: 10000 }, async t => {
		const factory = asrProbeModule.createStartupAsrProbe;
		const probed = [];
		let entered;
		const awaitingPreflight = new Promise(resolve => { entered = resolve; });
		t.mock.method(asrProbeModule, 'createStartupAsrProbe', options => factory({ ...options,
			createWorker: () => assert.fail('Cancelled fixture cannot start a worker'),
			gpuPreflight: ({ signal }) => new Promise(resolve => {
				probed.push(options.modelId);
				signal.addEventListener('abort', () => resolve({
					success: false, category: 'cancelled', termination_confirmed: confirmed,
				}), { once: true });
				entered();
			}) }));
		t.mock.method(imageProbeModule, 'createStartupImageUpscaleProbe', options => {
			assert.equal(options.enabled, false, 'A stopped batch may not attempt image upscale');
			return { start() {}, close() {}, status: () => ({ outcome: 'disabled' }) };
		});
		const { startServer } = loadBatchServer();
		const { server } = await startServer({ ...startupOptions, ...noIndividualRequests, operatorMediaGpuProbes: true,
			asrSandbox: { dockerExecutable: process.execPath } });
		const shutdown = () => confirmed ? server.prepareShutdown() : assert.rejects(server.prepareShutdown(), {
			code: 'MEDIA_OPERATOR_GPU_SHUTDOWN_UNCONFIRMED', termination_confirmed: false,
		});
		t.after(shutdown);
		await awaitingPreflight;
		await shutdown();
		const evidence = server.operatorMediaProbeBatchStatus();
		assert.equal(evidence.outcome, confirmed ? 'cancelled' : 'quarantined');
		assert.equal(evidence.termination_confirmed, confirmed);
		assert.deepEqual(probed, [fixedAsrPlan[0]]);
		assert.ok(evidence.asr.slice(1).every(result => result.outcome === 'not_run'));
		assert.equal(evidence.image_upscale.outcome, 'not_run');
		assert.equal(server.jobManager.running.size, confirmed ? 0 : 1);
	});
}

function loadBatchFactory() {
	const batchPath = require.resolve('../src/media-operator-probe-batch');
	delete require.cache[batchPath];
	return require(batchPath).createStartupMediaProbeBatch;
}

for (const confirmed of [true, false]) {
	test(`batch deadline cancels only the active probe and waits for teardown (confirmed: ${confirmed})`, async t => {
		const probed = [];
		let resolveOutcome, finishClose;
		const outcome = new Promise(resolve => { resolveOutcome = resolve; });
		const teardown = new Promise((resolve, reject) => {
			finishClose = () => confirmed ? resolve() : reject(new Error('Unconfirmed teardown'));
		});
		let closeCalls = 0;
		t.mock.method(asrProbeModule, 'createStartupAsrProbe', ({ modelId }) => ({
			start() { probed.push(modelId); return outcome; },
			close() { closeCalls++; return teardown; },
		}));
		t.mock.method(imageProbeModule, 'createStartupImageUpscaleProbe', () => assert.fail('Deadline must stop later probes'));
		const createBatch = loadBatchFactory();
		const batch = createBatch({ enabled: true, isListening: () => true, deadlineMs: 15 });
		const attempt = batch.start();
		await delay(60);
		assert.equal(closeCalls, 1);
		assert.deepEqual(probed, [fixedAsrPlan[0]]);
		const shutdown = confirmed ? batch.close() : assert.rejects(batch.close(), {
			code: 'MEDIA_OPERATOR_GPU_SHUTDOWN_UNCONFIRMED', termination_confirmed: false,
		});
		resolveOutcome({ model_id: probed[0], outcome: 'cancelled', termination_confirmed: confirmed });
		await delay(5);
		assert.equal(batch.status().outcome, 'running');
		finishClose();
		const evidence = await attempt;
		await shutdown;
		assert.equal(evidence.outcome, confirmed ? 'timed_out' : 'quarantined');
		assert.equal(evidence.stop_reason, 'timed_out');
		assert.equal(evidence.termination_confirmed, confirmed);
		assert.equal(closeCalls, 1);
		assert.deepEqual(probed, [fixedAsrPlan[0]]);
		assert.ok(evidence.asr.slice(1).every(result => result.outcome === 'not_run'));
	});
}

test('a late successful result cannot start another worker before the deadline callback runs', async t => {
	let time = 0;
	const probed = [];
	t.mock.method(asrProbeModule, 'createStartupAsrProbe', ({ modelId }) => ({
		start() {
			probed.push(modelId);
			time = 40001;
			return { model_id: modelId, outcome: 'passed', termination_confirmed: true };
		},
		close() { assert.fail('The completed worker is already stopped'); },
	}));
	t.mock.method(imageProbeModule, 'createStartupImageUpscaleProbe', () => assert.fail('Deadline must stop later probes'));
	const createBatch = loadBatchFactory();
	const batch = createBatch({ enabled: true, isListening: () => true, deadlineMs: 40000, now: () => time });
	const evidence = await batch.start();
	await batch.close();
	assert.equal(evidence.outcome, 'timed_out');
	assert.equal(evidence.termination_confirmed, true);
	assert.equal(evidence.asr[0].outcome, 'passed');
	assert.deepEqual(probed, [fixedAsrPlan[0]]);
});

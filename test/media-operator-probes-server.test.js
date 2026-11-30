'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { after, test } = require('node:test');
const { OPERATOR_ASR_GPU_PROBE_ENV, OPERATOR_IMAGE_UPSCALE_GPU_PROBE_ENV } = require('../src/media-operator-probe-config');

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
	const { startServer } = require(serverPath);
	const cold = await startServer(startupOptions);
	t.after(() => cold.server.prepareShutdown());
	assert.equal(cold.server.operatorAsrProbeStatus().outcome, 'disabled');
	assert.equal(cold.server.operatorImageUpscaleProbeStatus().outcome, 'disabled');
	await cold.server.prepareShutdown();

	process.env[OPERATOR_ASR_GPU_PROBE_ENV] = 'whisper-small';
	process.env[OPERATOR_IMAGE_UPSCALE_GPU_PROBE_ENV] = 'true';
	const loose = await startServer(startupOptions);
	t.after(() => loose.server.prepareShutdown());
	assert.equal(loose.server.operatorAsrProbeStatus().outcome, 'configuration_required');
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
	assert.doesNotMatch(await reply.text(), /relay_queue_shared_gpu|asr-legacy-cuda|image-upscale-cuda-models-v1/);
	const status = await fetch(`http://127.0.0.1:${port}/v1/status`, { signal: AbortSignal.timeout(5000) });
	assert.equal(status.status, 503); // Providers have not refreshed in this fixture.
	assert.doesNotMatch(await status.text(), /relay_queue_shared_gpu|asr-legacy-cuda|image-upscale-cuda-models-v1/);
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

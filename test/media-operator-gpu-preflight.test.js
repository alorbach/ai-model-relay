'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { checkMediaOperatorGpu } = require('../src/media-operator-gpu-preflight');

const windows = process.platform === 'win32';
const dockerHost = windows ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
const nvidiaSmi = windows ? 'C:\\Windows\\System32\\nvidia-smi.exe' : '/usr/bin/nvidia-smi';
const result = (stdout = '', options) => ({ ok: true, closed: true, stdout: Buffer.from(stdout), ...options });
const device = (row, mode = 'WDDM') => result(windows ? `${row}, ${mode}` : row);

async function evaluate(results, controller = new AbortController()) {
	const commands = [];
	const outcome = await checkMediaOperatorGpu({
		dockerExecutable: process.execPath, minimumFreeMiB: 6144, signal: controller.signal,
	}, (executable, args, options) => {
		assert.ok(commands.length < results.length, 'Unexpected preflight command');
		assert.equal(options.signal, controller.signal);
		const windowsQuery = process.platform === 'win32';
		assert.deepEqual(options.env, { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent',
			...(windowsQuery ? { SystemRoot: process.env.SystemRoot } : {}),
			...(windowsQuery && executable === nvidiaSmi ? { ProgramFiles: 'C:\\Program Files' } : {}) });
		assert.equal(options.timeout, 2500);
		assert.equal(options.closeGrace, 1000);
		assert.equal(options.stdoutLimit, 8192);
		const response = results[commands.length];
		commands.push({ executable, args });
		return typeof response === 'function' ? response() : response;
	});
	return { outcome, commands };
}

test('allows bounded desktop activity and exactly the required VRAM using fixed read-only commands', async () => {
	const { outcome, commands } = await evaluate([result(), result(), device('0, 6144, 12288, 25')]);
	assert.equal(outcome, null);
	assert.deepEqual(commands, [
		{ executable: process.execPath, args: ['--host', dockerHost, 'container', 'ls', '--all', '--filter', 'name=^/relay-', '--format', '{{.Names}}'] },
		{ executable: nvidiaSmi, args: ['--query-compute-apps=pid', '--format=csv,noheader,nounits'] },
		{ executable: nvidiaSmi, args: [
			'--query-gpu=index,memory.free,memory.total,utilization.gpu' + (windows ? ',driver_model.current' : ''),
			'--format=csv,noheader,nounits',
		] },
	]);
});

test('Windows NVIDIA queries use the fixed installation root without forwarding it to Docker', { skip: !windows }, async () => {
	const original = process.env.ProgramFiles;
	try {
		process.env.ProgramFiles = 'C:\\Untrusted Program Files';
		const { outcome, commands } = await evaluate([result(), result(), device('0, 9000, 12288, 6')]);
		assert.equal(outcome, null);
		assert.equal(commands.length, 3);
	} finally {
		if (original === undefined) delete process.env.ProgramFiles;
		else process.env.ProgramFiles = original;
	}
});

test('WDDM PID rows alone do not reject a probe and capacity checks still apply', { skip: !windows }, async () => {
	const reported = result('1\r\n4294967295\r\n');
	const admitted = await evaluate([result(), reported, device('0, 6144, 12288, 25')]);
	assert.equal(admitted.outcome, null);
	assert.equal(admitted.commands.length, 3);
	for (const [sample, code] of [
		[device('0, 6144, 12288, 26'), 'operator_gpu_device_active'],
		[device('0, 6143, 12288, 25'), 'operator_gpu_vram_insufficient'],
		[device('0, 6144, 12288, 25', '[N/A]'), 'operator_gpu_device_snapshot_unavailable'],
		[result('0, 6144, 12288, 25'), 'operator_gpu_device_snapshot_unavailable'],
		[device('0, 6144, 12288, 25', 'TCC'), 'operator_gpu_compute_active'],
		[device('0, 6144, 12288, 25', 'MCDM'), 'operator_gpu_compute_active'],
	]) {
		assert.deepEqual((await evaluate([result(), reported, sample])).outcome,
			{ success: false, code, termination_confirmed: true });
	}
});

test('Linux rejects reported compute PIDs without using a Windows driver-mode exception', async () => {
	const platform = Object.getOwnPropertyDescriptor(process, 'platform');
	try {
		Object.defineProperty(process, 'platform', { value: 'linux' });
		const { outcome, commands } = await evaluate([result(), result('10\r\n21\r\n')]);
		assert.deepEqual(outcome, { success: false, code: 'operator_gpu_compute_active', termination_confirmed: true });
		assert.equal(commands.length, 2);
		assert.equal(commands[1].executable, '/usr/bin/nvidia-smi');
	} finally {
		Object.defineProperty(process, 'platform', platform);
	}
});

for (const [label, expected, values] of [
	['any existing Relay container', 'operator_gpu_other_relay_container', [result('relay-asr-test\n')]],
	['daemon failure', 'operator_gpu_docker_inventory_unavailable', [result('', { ok: false })]],
	['unavailable compute information', 'operator_gpu_compute_snapshot_unavailable', [result(), result('[N/A]')]],
	['zero PID', 'operator_gpu_compute_snapshot_unavailable', [result(), result('0')]],
	['PID with leading zero', 'operator_gpu_compute_snapshot_unavailable', [result(), result('01')]],
	['PID above the uint32 limit', 'operator_gpu_compute_snapshot_unavailable', [result(), result('4294967296')]],
	['overlong PID', 'operator_gpu_compute_snapshot_unavailable', [result(), result('1\r\n123456789012345678901')]],
	['compute query failure', 'operator_gpu_compute_snapshot_unavailable', [result(), result('', { ok: false })]],
	['GPU device index mismatch', 'operator_gpu_device_snapshot_unavailable', [result(), result(), device('1, 12000, 12288, 2')]],
	['multiple GPU devices', 'operator_gpu_device_snapshot_unavailable', [result(), result(), result('0, 9000, 12288, 4\r\n1, 9000, 12288, 0')]],
	['impossible free memory', 'operator_gpu_device_snapshot_unavailable', [result(), result(), device('0, 12289, 12288, 0')]],
	['high device activity', 'operator_gpu_device_active', [result(), result(), device('0, 6000, 12288, 26')]],
	['low free memory', 'operator_gpu_vram_insufficient', [result(), result(), device('0, 6143, 12288, 6')]],
]) {
	test(`refuses a worker start for ${label}`, async () => {
		const { outcome, commands } = await evaluate(values);
		assert.deepEqual(outcome, { success: false, code: expected, termination_confirmed: true });
		assert.equal(commands.length, values.length);
	});
}

test('an aborted query admits nothing, and uncertainty can quarantine the reservation', async () => {
	const controller = new AbortController();
	const cancelled = { success: false, category: 'cancelled', termination_confirmed: true };
	const first = await evaluate([() => { controller.abort(); return result(); }], controller);
	assert.deepEqual(first.outcome, cancelled);
	assert.deepEqual(await evaluate([], controller), { outcome: cancelled, commands: [] });
	const uncertain = await evaluate([result('', { ok: false, closed: false })]);
	assert.deepEqual(uncertain.outcome, { success: false, code: 'operator_gpu_docker_inventory_unavailable',
		termination_confirmed: false });
});

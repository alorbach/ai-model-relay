'use strict';

const { runBounded } = require('./remotion-d3d12-runtime');

const GPU_SCOPE = Object.freeze({
	gpu_scope: 'relay_queue_shared_gpu', host_exclusivity: 'unverified', gpu_priority: 'unverified',
});
const MAX_UTILIZATION_PERCENT = 25;
const GPU_PROVIDERS = new Set(['local-upscale', 'local-image', 'local-asr', 'local-encode']);

function relayGpuSlotBusy(jobManager) {
	const gpuJob = job => job.resource === 'gpu' || GPU_PROVIDERS.has(job.provider);
	return jobManager.running.size >= jobManager.maxConcurrent ||
		[...jobManager.running.values(), ...jobManager.queue].some(gpuJob);
}

function preflightFailure(code, terminationConfirmed = true) {
	return { success: false, code, termination_confirmed: terminationConfirmed };
}

// The worker and these read-only commands use the same local Docker endpoint,
// regardless of the parent process's Docker host, context or proxy settings.
async function checkMediaOperatorGpu({ dockerExecutable, minimumFreeMiB, signal }, execute = runBounded) {
	const windows = process.platform === 'win32';
	const dockerHost = windows ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
	const nvidiaSmi = windows ? 'C:\\Windows\\System32\\nvidia-smi.exe' : '/usr/bin/nvidia-smi';
	const env = { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent',
		...(windows ? { SystemRoot: process.env.SystemRoot } : {}) };
	const options = { env, signal, timeout: 2500, closeGrace: 1000, stdoutLimit: 8192 };
	// Windows NVML needs ProgramFiles to find its installed driver components.
	const nvidiaOptions = windows ? { ...options, env: { ...env, ProgramFiles: 'C:\\Program Files' } } : options;
	const cancelled = { success: false, category: 'cancelled', termination_confirmed: true };
	const checked = async (executable, args, unavailable, commandOptions = options) => {
		if (signal.aborted) return { failure: cancelled };
		const result = await execute(executable, args, commandOptions);
		if (result.closed !== true) return { failure: preflightFailure(unavailable, false) };
		if (signal.aborted) return { failure: cancelled };
		if (!result.ok || !Buffer.isBuffer(result.stdout)) return { failure: preflightFailure(unavailable) };
		return { output: result.stdout.toString('utf8').trim() };
	};

	const relayContainers = await checked(dockerExecutable,
		['--host', dockerHost, 'container', 'ls', '--all', '--filter', 'name=^/relay-', '--format', '{{.Names}}'],
		'operator_gpu_docker_inventory_unavailable');
	if (relayContainers.failure) return relayContainers.failure;
	if (relayContainers.output) return preflightFailure('operator_gpu_other_relay_container');

	const compute = await checked(nvidiaSmi, ['--query-compute-apps=pid', '--format=csv,noheader,nounits'],
		'operator_gpu_compute_snapshot_unavailable', nvidiaOptions);
	if (compute.failure) return compute.failure;
	if (compute.output) {
		return preflightFailure(/^\d+(?:\r?\n\d+)*$/.test(compute.output)
			? 'operator_gpu_compute_active' : 'operator_gpu_compute_snapshot_unavailable');
	}

	// With a single visible GPU, host ordinal zero and the fixed Docker GPU
	// ordinal are unambiguous. Multi-GPU systems need an explicit UUID binding.
	const gpu = await checked(nvidiaSmi, ['--query-gpu=index,memory.free,memory.total,utilization.gpu', '--format=csv,noheader,nounits'],
		'operator_gpu_device_snapshot_unavailable', nvidiaOptions);
	if (gpu.failure) return gpu.failure;
	const match = /^0, *(\d{1,7}), *(\d{1,7}), *(\d{1,3})$/.exec(gpu.output);
	if (!match) return preflightFailure('operator_gpu_device_snapshot_unavailable');
	const [, free, total, utilization] = match.map(Number);
	if (total <= 0 || free > total || utilization > 100) return preflightFailure('operator_gpu_device_snapshot_unavailable');
	if (utilization > MAX_UTILIZATION_PERCENT) return preflightFailure('operator_gpu_device_active');
	if (free < minimumFreeMiB) return preflightFailure('operator_gpu_vram_insufficient');
	return null;
}

module.exports = { GPU_SCOPE, relayGpuSlotBusy, checkMediaOperatorGpu };

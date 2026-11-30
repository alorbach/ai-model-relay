'use strict';

const assert = require('assert');
const { JobManager } = require('../src/job-manager');
const { OperatorGpuCoordinator, createStartupRemotionProbe } = require('../src/operator-gpu-coordinator');
const TEST = 'remotion-webgl-128-v1';
const IMAGE = 'sha256:' + 'a'.repeat(64);
const done = { success: true, termination_confirmed: true };
const tick = () => new Promise(resolve => setImmediate(resolve));
const coordinator = (jobManager, runFixture = () => done) => new OperatorGpuCoordinator({ jobManager, enabled: true, imageId: IMAGE, runFixture });

(async () => {
	const originalWarn = console.warn;
	const warnings = [];
	console.warn = message => warnings.push(message);
	try {
	const disabledManager = new JobManager();
	assert.throws(() => new OperatorGpuCoordinator({ jobManager: disabledManager }).submit(TEST), { code: 'operator_gpu_disabled' });
	assert.strictEqual(disabledManager.nextId, 1);
	assert.throws(() => coordinator({ enqueue() {} }), /shared JobManager/);
	for (const imageId of ['latest', 'image:latest', IMAGE.toUpperCase(), 'sha256:123', IMAGE + '\n']) {
		assert.throws(() => new OperatorGpuCoordinator({ jobManager: disabledManager, enabled: true, imageId, runFixture() {} }), /immutable/);
	}
	{
		const manager = new JobManager(); let observed;
		const local = coordinator(manager, specification => { observed = specification; return done; });
		for (const value of [null, {}, 'other', '../test', 'https://example.com']) assert.throws(() => local.submit(value), { code: 'operator_gpu_unknown_test' });
		assert.throws(() => local.submit(TEST, { image: 'client-image' }), { code: 'operator_gpu_unknown_test' });
		const job = local.submit(TEST);
		assert.strictEqual(manager.running.get(job.id).resource, 'gpu');
		assert.strictEqual(manager.running.get(job.id).requireTerminationConfirmation, true);
		assert.throws(() => local.submit(TEST), { code: 'operator_gpu_busy' });
		await job.promise;
		assert.strictEqual(observed.imageId, IMAGE);
		assert.strictEqual(observed.fixture.width, 128);
		assert.strictEqual(observed.fixture.requireHardwareWebgl, true);
		assert.ok(Object.isFrozen(observed) && Object.isFrozen(observed.fixture) && Object.isFrozen(observed.context));
		assert.strictEqual(local.cancel(job.id), false);
	}
	for (const metadata of [{ resource: 'gpu' }, { provider: 'local-asr' }, { provider: 'local-image' }, { provider: 'local-upscale' }, { provider: 'local-encode' }]) {
		const manager = new JobManager(); let release;
		const existing = manager.enqueue(metadata, () => new Promise(resolve => { release = resolve; }));
		const local = coordinator(manager);
		assert.throws(() => local.submit(TEST), { code: 'operator_gpu_busy' });
		assert.strictEqual(local.cancel(existing.id), false);
		assert.strictEqual(manager.running.get(existing.id).cancelled, false);
		await tick(); release(done); await existing.promise;
	}
	{
		const manager = new JobManager({ maxConcurrent: 1 }); let release;
		const cpu = manager.enqueue({}, () => new Promise(resolve => { release = resolve; }));
		const first = coordinator(manager); const second = coordinator(manager);
		const queued = first.submit(TEST);
		assert.strictEqual(manager.queue[0].id, queued.id);
		assert.throws(() => second.submit(TEST), { code: 'operator_gpu_busy' });
		assert.strictEqual(second.cancel(queued.id), false);
		assert.strictEqual(first.cancel(cpu.id), false);
		assert.strictEqual(first.cancel(queued.id), true);
		assert.strictEqual((await queued.promise).termination_confirmed, true);
		await tick(); release(done); await cpu.promise;
	}
	{
		const manager = new JobManager(); const local = coordinator(manager); let reentered = false;
		manager.onChange = () => { reentered = true; assert.throws(() => local.submit(TEST), { code: 'operator_gpu_busy' }); };
		const job = local.submit(TEST);
		manager.onChange = () => {};
		await job.promise; assert.strictEqual(reentered, true);
	}
	for (const outcome of [() => ({ success: true }), () => ({ success: true, termination_confirmed: false }), () => { throw new Error('worker uncertainty'); }]) {
		const manager = new JobManager(); const local = coordinator(manager, outcome);
		const job = local.submit(TEST); const result = await job.promise;
		assert.strictEqual(result.quarantined, true);
		assert.strictEqual(manager.running.get(job.id).status, 'quarantined');
		assert.throws(() => coordinator(manager).submit(TEST), { code: 'operator_gpu_busy' });
		assert.strictEqual(local.cancel(job.id), false);
	}
	{
		// A real observer exception after queue.push must not hide the handle or
		// strand either the new GPU job or unrelated CPU work.
		let notifications = 0; let diagnostics = 0;
		const observerError = new Error('status observer failed');
		const manager = new JobManager({ maxConcurrent: 1,
			onChange() { notifications++; throw observerError; },
			onChangeError(error) { assert.strictEqual(error, observerError); diagnostics++; throw new Error('diagnostic observer failed too'); },
		});
		let releaseCpu; let fixtureCalls = 0;
		const cpu = manager.enqueue({}, () => new Promise(resolve => { releaseCpu = resolve; }));
		const local = coordinator(manager, () => { fixtureCalls++; return done; });
		const cancelled = local.submit(TEST);
		assert.strictEqual(manager.queue[0].id, cancelled.id);
		assert.strictEqual(local.cancel(cpu.id), false);
		assert.strictEqual(manager.running.get(cpu.id).cancelled, false);
		assert.strictEqual(local.cancel(cancelled.id), true);
		assert.strictEqual((await cancelled.promise).category, 'cancelled');
		const admitted = local.submit(TEST);
		assert.strictEqual(manager.queue.length, 1);
		assert.strictEqual(manager.queue[0].id, admitted.id);
		assert.throws(() => local.submit(TEST), { code: 'operator_gpu_busy' });
		await tick(); releaseCpu(done); await cpu.promise;
		await admitted.promise;
		assert.strictEqual(fixtureCalls, 1, 'Only the returned, uncancelled handle starts its fixture.');
		assert.strictEqual(manager.running.size, 0);
		assert.strictEqual(manager.queue.length, 0);
		assert.strictEqual(notifications, diagnostics);
		assert.ok(notifications >= 6);
	}
	{
		const manager = new JobManager({ onChange() { throw new Error('status observer failed'); } });
		const local = coordinator(manager, () => ({ success: true }));
		const uncertain = local.submit(TEST);
		assert.strictEqual((await uncertain.promise).quarantined, true);
		assert.strictEqual(manager.running.get(uncertain.id).status, 'quarantined');
		assert.throws(() => local.submit(TEST), { code: 'operator_gpu_busy' });
		const foreign = await manager.enqueue({}, () => done).promise;
		assert.strictEqual(foreign.success, true, 'An observer failure does not prevent unrelated CPU completion.');
		assert.strictEqual(manager.running.size, 1, 'Unconfirmed GPU termination keeps its reservation.');
	}
	{
		let observedErrors = 0;
		const secret = 'private-observer-data';
		const manager = new JobManager({
			async onChange() { throw new Error(secret); },
			async onChangeError() { observedErrors++; throw new Error(secret); },
		});
		const local = coordinator(manager);
		const job = local.submit(TEST);
		assert.strictEqual((await job.promise).success, true);
		await tick();
		assert.ok(observedErrors >= 3, 'Rejected observer promises are diagnosed.');
		assert.strictEqual(manager.running.size, 0);
		assert.ok(warnings.length > 0);
		assert.ok(warnings.every(message => message === 'JobManager change observer failed.'), 'Fallback diagnostics contain no observer error data.');
	}
	{
		const manager = new JobManager(); let release;
		const local = coordinator(manager, ({ context }) => new Promise(resolve => {
			release = resolve;
			context.signal.addEventListener('abort', () => resolve({ success: false, category: 'cancelled', termination_confirmed: false }));
		}));
		const job = local.submit(TEST); await tick();
		assert.strictEqual(local.cancel(job.id), true);
		assert.strictEqual((await job.promise).quarantined, true);
		assert.strictEqual(manager.running.get(job.id).status, 'quarantined');
		release(done);
	}
	{
		const manager = new JobManager();
		let resolve;
		const probe = createStartupRemotionProbe({ jobManager: manager, enabled: true, d3d12: true, imageId: IMAGE, approvedImageId: IMAGE,
			runProbe: imageId => {
				assert.strictEqual(imageId, IMAGE);
				return new Promise(done => { resolve = done; });
			} });
		const attempt = probe.start();
		await tick();
		const [job] = manager.running.values();
		assert.strictEqual(job.model, 'remotion-d3d12-128-v1');
		assert.strictEqual(job.resource, 'gpu');
		assert.strictEqual(job.requireTerminationConfirmation, true);
		assert.throws(() => coordinator(manager).submit(TEST), { code: 'operator_gpu_busy' });
		resolve({ success: false, code: 'remotion_gpu_capacity_unverified', termination_confirmed: true,
			capacity_check: { reason: 'parse', samples: 1, elapsed_ms: 20, raw_output: 'private file and adapter data' },
			renderer_check: { stage: 'pre_render', outcome: 'error', raw_output: 'private URL',
				egl: { stage: 'renderer', outcome: 'rejected', renderer: 'software', readback: 'host-only raw bytes', address: 'private URL' },
				before: { step: 'cdp_command_line', cdp: 'other_nvidia', flags: 'host-only raw flags' } } });
		const evidence = await attempt;
		assert.strictEqual(evidence.test, 'remotion-d3d12-webgl');
		assert.strictEqual(evidence.outcome, 'gpu_capacity_unverified');
		assert.strictEqual(evidence.execution_scope, 'relay_queue_shared_gpu');
		assert.strictEqual(evidence.host_exclusivity, 'unverified');
		assert.deepStrictEqual(evidence.capacity_check, { reason: 'parse', samples: 1, elapsed_ms: 20 });
		assert.deepStrictEqual(evidence.renderer_check, { stage: 'pre_render', outcome: 'error',
			egl: { stage: 'renderer', outcome: 'rejected', renderer: 'software' },
			before: { step: 'cdp_command_line', cdp: 'other_nvidia' } });
		assert.strictEqual(evidence.publication_approved, false);
		assert.strictEqual(manager.running.size, 0);
		await probe.close();
	}
	{
		const manager = new JobManager({ maxConcurrent: 1 });
		let completeCpu;
		const cpu = manager.enqueue({}, () => new Promise(resolve => { completeCpu = resolve; }));
		const existingGpu = manager.enqueue({ resource: 'gpu' }, () => done);
		const probe = createStartupRemotionProbe({ jobManager: manager, enabled: true, imageId: IMAGE, approvedImageId: IMAGE,
			runProbe: () => assert.fail('A busy startup must not execute the fixture') });
		assert.strictEqual((await probe.start()).outcome, 'busy');
		assert.deepStrictEqual(manager.queue.map(job => job.id), [existingGpu.id]);
		assert.strictEqual(manager.running.get(cpu.id).cancelled, false);
		completeCpu(done);
		await Promise.all([cpu.promise, existingGpu.promise]);
		assert.strictEqual((await probe.start()).outcome, 'busy', 'A busy startup does not retry after the queue drains');
	}
	{
		const manager = new JobManager({ maxConcurrent: 1 });
		let completeCpu;
		const cpu = manager.enqueue({}, () => new Promise(resolve => { completeCpu = resolve; }));
		const probe = createStartupRemotionProbe({ jobManager: manager, enabled: true, imageId: IMAGE, approvedImageId: IMAGE,
			runProbe: () => assert.fail('An expired queued probe must not start'), deadlineMs: 20 });
		assert.strictEqual((await probe.start()).outcome, 'timed_out');
		assert.strictEqual(manager.running.get(cpu.id).cancelled, false);
		assert.strictEqual(manager.queue.length, 0);
		completeCpu(done);
		await cpu.promise;
	}
	{
		const manager = new JobManager();
		let signal, completeProbe;
		const probe = createStartupRemotionProbe({ jobManager: manager, enabled: true, imageId: IMAGE, approvedImageId: IMAGE, deadlineMs: 20,
			runProbe: (image, context) => new Promise(resolve => { signal = context.signal; completeProbe = resolve; }) });
		assert.strictEqual((await probe.start()).outcome, 'quarantined');
		assert.strictEqual(signal.aborted, true);
		completeProbe(done);
		await tick();
		assert.strictEqual([...manager.running.values()][0].status, 'quarantined', 'Late results cannot release an unconfirmed reservation');
		await assert.rejects(probe.close(), { code: 'REMOTION_OPERATOR_GPU_SHUTDOWN_UNCONFIRMED' });
	}
	{
		const manager = new JobManager();
		const operation = createStartupRemotionProbe({ jobManager: manager, enabled: true, imageId: IMAGE, approvedImageId: null,
			runProbe: () => assert.fail('A missing approval may not start Docker') });
		assert.strictEqual((await operation.start()).outcome, 'acceptance_required');
		assert.strictEqual(manager.nextId, 1);
	}
	console.log('operator GPU coordinator tests passed');
	} finally { console.warn = originalWarn; }
})().catch(error => { console.error(error); process.exitCode = 1; });

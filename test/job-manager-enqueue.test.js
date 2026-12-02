'use strict';

const assert = require('assert');
const crypto = require('crypto');
const { JobManager } = require('../src/job-manager');

const tick = () => new Promise((resolve) => setImmediate(resolve));
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const owner = { origin: 'https://render.example', ownerHash: hash('authenticated-owner') };
const otherOwner = { ...owner, ownerHash: hash('different-owner') };
const confirmed = { success: true, termination_confirmed: true };

(async () => {
	{
		const manager = new JobManager({ maxConcurrent: 1 });
		let complete;
		const first = manager.enqueue({ requestId: 'duplicate-id', ...owner }, () => new Promise((resolve) => { complete = resolve; }));
		let secondStarted = false;
		const second = manager.enqueue({ requestId: 'duplicate-id', ...owner }, () => { secondStarted = true; return confirmed; });
		assert.strictEqual(typeof first.id, 'number'); assert.ok(first.promise instanceof Promise); assert.notStrictEqual(first.id, second.id);
		await tick();
		assert.strictEqual(manager.cancelOwned(second.id, otherOwner), false);
		assert.strictEqual(manager.cancelOwned(second.id, { ...owner, origin: 'https://other.example' }), false);
		assert.strictEqual(manager.cancel(second.id), false);
		assert.strictEqual(manager.cancelByRequestId('duplicate-id', '', owner.origin), false, 'Legacy request-id cancellation must not bypass an owner binding.');
		assert.strictEqual(manager.cancelOwned(second.id, owner), true);
		const cancelled = await second.promise; assert.strictEqual(cancelled.category, 'cancelled'); assert.strictEqual(cancelled.termination_confirmed, true);
		assert.strictEqual(secondStarted, false);
		assert.strictEqual(manager.snapshot().active[0].id, first.id);
		assert.ok(!JSON.stringify(manager.snapshot()).includes(owner.ownerHash));
		complete(confirmed); await first.promise;
		assert.strictEqual(manager.cancelOwned(second.id, owner), false);
	}
	{
		const manager = new JobManager(); let invoked = false;
		const job = manager.enqueue({ ...owner, provider: 'local-encode' }, () => { invoked = true; return confirmed; });
		assert.strictEqual(manager.cancelOwned(job.id, owner), true);
		assert.strictEqual((await job.promise).termination_confirmed, true); assert.strictEqual(invoked, false);
		assert.throws(() => manager.enqueue({ ownerHash: 'raw-token' }, () => confirmed), /Owner binding/);
		assert.throws(() => manager.enqueue({ ...owner, origin: owner.origin + '/path' }, () => confirmed), /canonical origin/);
		await assert.rejects(manager.run({}, null), /runner function/);
		assert.throws(() => manager.enqueue({}, null), /runner function/);
		const legacy = manager.run({ type: 'chat' }, () => ({ success: true })); assert.ok(legacy instanceof Promise); await legacy;
	}
	{
		const manager = new JobManager();
		let complete;
		const result = manager.run({ ...owner, type: 'transcribe', provider: 'local-asr', requestId: 'running-asr', allowOwnerRunningCancel: true },
			() => new Promise(resolve => { complete = resolve; }));
		await tick();
		assert.strictEqual(manager.cancelOwnedByRequestId('running-asr', owner, 'transcribe', 'local-asr'), 'cancelling');
		complete({ success: true });
		assert.strictEqual((await result).quarantined, true, 'An owner-aborted GPU job requires positive teardown evidence.');
		assert.strictEqual(manager.snapshot().active[0].status, 'quarantined');
	}
	{
		const capability = Symbol('supervised GPU recovery');
		const manager = new JobManager({ maxConcurrent: 2, cancelGraceMs: 1, quarantineReleaseCapability: capability });
		let resolveWorker;
		const uncertain = manager.enqueue({ ...owner, resource: 'gpu' }, () => new Promise((resolve) => { resolveWorker = resolve; }));
		let nextGpuStarted = false;
		const nextGpu = manager.enqueue({ ...owner, provider: 'local-encode' }, () => { nextGpuStarted = true; return confirmed; });
		await tick();
		assert.strictEqual(manager.cancelOwned(uncertain.id, owner), true);
		resolveWorker({ success: false, category: 'cancelled', termination_confirmed: false, artifact: { bytes: Buffer.from('private') } });
		const result = await uncertain.promise;
		assert.strictEqual(result.code, 'local_gpu_termination_unconfirmed'); assert.strictEqual(result.quarantined, true); assert.strictEqual(result.termination_confirmed, false);
		assert.strictEqual(result.artifact, undefined);
		assert.strictEqual(manager.snapshot().active[0].status, 'quarantined');
		assert.strictEqual(manager.snapshot().active[0].requires_operator_recovery, true);
		assert.strictEqual(manager.running.get(uncertain.id).runner, null, 'Quarantine must not retain the original closure or its input buffers.');
		assert.strictEqual(manager.snapshot().running_count, 1); assert.strictEqual(nextGpuStarted, false);
		await manager.run({ type: 'chat' }, () => ({ success: true })); // CPU work can still use another slot.
		manager.setMaxConcurrent(10); await tick(); assert.strictEqual(nextGpuStarted, false);
		assert.strictEqual(manager.cancel(uncertain.id, owner), false);
		manager.finish(manager.running.get(uncertain.id), 'completed', confirmed); // Cannot bypass quarantine through finish().
		assert.strictEqual(manager.snapshot().running_count, 1);
		assert.strictEqual(manager.releaseQuarantine(uncertain.id, { capability: Symbol('supervised GPU recovery'), terminationConfirmed: true }), false);
		assert.strictEqual(manager.releaseQuarantine(uncertain.id, { capability, terminationConfirmed: false }), false);
		assert.strictEqual(manager.releaseQuarantine(uncertain.id, { capability }), false);
		assert.strictEqual(manager.releaseQuarantine(uncertain.id, { capability, terminationConfirmed: true }), true);
		await nextGpu.promise; assert.strictEqual(nextGpuStarted, true);
		assert.strictEqual(manager.releaseQuarantine(uncertain.id, { capability, terminationConfirmed: true }), false);
	}
	{
		const capability = Symbol('verified cancellation recovery');
		const manager = new JobManager({ maxConcurrent: 2, quarantineReleaseCapability: capability, cancelGraceMs: 1 });
		let completeLate;
		const hanging = manager.enqueue({ ...owner, resource: 'gpu' }, () => new Promise((resolve) => { completeLate = resolve; }));
		let startedNext = false;
		const next = manager.enqueue({ resource: 'gpu' }, () => { startedNext = true; return confirmed; });
		await tick();
		assert.strictEqual(manager.running.get(hanging.id).runner, null, 'A started runner closure is no longer needed by the manager.');
		assert.strictEqual(manager.recoverCancelledJob(hanging.id, { capability, terminationConfirmed: true }), false, 'A running job cannot be released through cancellation recovery.');
		assert.strictEqual(manager.cancelOwned(hanging.id, owner), true);
		await new Promise((resolve) => setTimeout(resolve, 5));
		assert.strictEqual(startedNext, false, 'Grace expiry must not release a pending GPU execution.');
		assert.strictEqual(manager.recoverCancelledJob(hanging.id, { capability: Symbol('verified cancellation recovery'), terminationConfirmed: true }), false);
		assert.strictEqual(manager.recoverCancelledJob(hanging.id, { capability, terminationConfirmed: false }), false);
		assert.strictEqual(manager.recoverCancelledJob(hanging.id, { capability }), false);
		assert.strictEqual(manager.snapshot().active[0].status, 'cancelling');
		assert.strictEqual(startedNext, false);
		assert.strictEqual(manager.recoverCancelledJob(hanging.id, { capability, terminationConfirmed: true }), true);
		const recovered = await hanging.promise;
		assert.strictEqual(recovered.code, 'local_gpu_cancel_recovered'); assert.strictEqual(recovered.termination_confirmed, true);
		await next.promise; assert.strictEqual(startedNext, true);
		assert.strictEqual(manager.recoverCancelledJob(hanging.id, { capability, terminationConfirmed: true }), false);
		completeLate({ success: true, termination_confirmed: false, artifact: { mime_type: 'video/mp4', bytes: Buffer.from('late bytes') } });
		await tick();
		assert.strictEqual(manager.artifact(hanging.id, 0), null, 'A late runner result cannot publish artifacts or overwrite recovery.');
		const history = manager.snapshot().recent.filter((job) => job.id === hanging.id);
		assert.strictEqual(history.length, 1); assert.strictEqual(history[0].status, 'cancelled'); assert.strictEqual(manager.snapshot().running_count, 0);
	}
	for (const outcome of ['missing', 'throw', 'legacy-negative', 'misleading-success', 'confirmed-error']) {
		const capability = Symbol('recovery'); const manager = new JobManager({ quarantineReleaseCapability: capability });
		let id;
		let promise;
		const runner = () => {
			if (outcome === 'throw' || outcome === 'confirmed-error') { const error = new Error('runtime failed'); if (outcome === 'confirmed-error') error.termination_confirmed = true; throw error; }
			if (outcome === 'misleading-success') return { success: true, termination_confirmed: false, artifact: { mime_type: 'video/mp4', bytes: Buffer.from('private') } };
			return outcome === 'missing' ? { success: true } : { success: false, termination_confirmed: false };
		};
		if (outcome === 'legacy-negative') { promise = manager.run({ resource: 'gpu' }, runner); id = 1; }
		else { const job = manager.enqueue({ resource: 'gpu' }, runner); promise = job.promise; id = job.id; }
		if (outcome === 'confirmed-error') { await assert.rejects(promise, /runtime failed/); assert.strictEqual(manager.snapshot().running_count, 0); continue; }
		assert.strictEqual((await promise).quarantined, true, outcome); assert.strictEqual(manager.snapshot().running_count, 1);
		assert.strictEqual(manager.artifact(id, 0), null, 'An unconfirmed result must never publish artifacts.');
		assert.strictEqual(manager.releaseQuarantine(id, { capability, terminationConfirmed: true }), true);
	}
	{
		const manager = new JobManager();
		const job = manager.enqueue({ resource: 'gpu' }, () => ({ success: false, termination_confirmed: false })); await job.promise;
		assert.strictEqual(manager.releaseQuarantine(job.id, { capability: Symbol(), terminationConfirmed: true }), false, 'Release is disabled without a configured recovery capability.');
	}
	{
		const result = { success: true, artifact: { mime_type: 'video/mp4', bytes: Buffer.from('encoded') } };
		// Cancellation must retain the GPU slot until the process runner settles.
		const manager = new JobManager({ maxConcurrent: 3, cancelGraceMs: 5 });
		let release;
		const first = manager.run({ requestId: 'gpu-first', type: 'encode', resource: 'gpu' }, () => new Promise((resolve) => { release = resolve; }));
		let nextStarted = false;
		const second = manager.run({ requestId: 'gpu-next', type: 'upscale', provider: 'local-upscale' }, () => { nextStarted = true; return result; });
		await tick();
		assert.strictEqual(manager.cancelByRequestId('gpu-first'), true);
		await new Promise((resolve) => setTimeout(resolve, 15));
		assert.strictEqual(nextStarted, false);
		assert.strictEqual(manager.snapshot().active[0].status, 'cancelling');
		release({ success: false, category: 'cancelled' });
		await Promise.all([first, second]);
		assert.strictEqual(nextStarted, true);
		assert.strictEqual(manager.artifactByRequestId('gpu-next').mime_type, 'video/mp4');
		// All built-in local GPU providers serialize with encoding, while the
		// CPU-only librosa music analyzer may use another shared-queue slot.
		const shared = new JobManager({ maxConcurrent: 5 });
		const starts = [];
		const releases = {};
		const work = (name) => () => { starts.push(name); return new Promise((resolve) => { releases[name] = resolve; }); };
		const jobs = [shared.run({ requestId: 'encode', resource: 'gpu' }, work('encode'))];
		for (const provider of ['local-asr', 'local-image', 'local-upscale']) jobs.push(shared.run({ requestId: provider, provider, resource: provider === 'local-asr' ? 'cpu' : '' }, work(provider)));
		jobs.push(shared.run({ requestId: 'music', provider: 'music-analysis' }, work('music')));
		await tick();
		assert.deepStrictEqual(starts, ['encode', 'music']);
		assert.strictEqual(shared.snapshot().queued[0].provider, 'local-asr', 'An advisory CPU hint must not let ASR bypass the GPU reservation.');
		releases.music({ success: true });
		await tick();
		for (const [index, name] of ['encode', 'local-asr', 'local-image', 'local-upscale'].entries()) {
			assert.strictEqual(shared.snapshot().running_count, 1);
			assert.strictEqual(shared.snapshot().queued_count, 3 - index);
			releases[name]({ success: true });
			await tick();
		}
		await Promise.all(jobs);
		assert.deepStrictEqual(starts, ['encode', 'music', 'local-asr', 'local-image', 'local-upscale']);
	}
	for (const stopped of [true, false]) {
		const manager = new JobManager();
		let exit;
		const active = manager.enqueue({ ...owner, resource: 'gpu' }, () => new Promise(resolve => { exit = resolve; }));
		const queued = manager.enqueue({ ...owner, resource: 'gpu' }, () => assert.fail('queued worker started during shutdown'));
		await tick();
		const shutdown = manager.stopGpuWork();
		assert.throws(() => manager.enqueue({}, () => {}), /shutting down/);
		assert.equal((await queued.promise).category, 'cancelled');
		assert.equal(manager.snapshot().active[0].status, 'cancelling');
		exit({ success: false, termination_confirmed: stopped });
		await active.promise;
		if (stopped) await shutdown;
		else await assert.rejects(shutdown, /termination could not be confirmed/);
	}
	console.log('job manager enqueue tests passed');
})().catch((error) => { console.error(error); process.exitCode = 1; });

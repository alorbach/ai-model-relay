'use strict';

const assert = require('assert');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { RenderJobStore } = require('../src/render-job-store');

const owner = 'authenticated-owner-secret';
const key = 'idempotency-key-secret';
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const input = { principal: owner, idempotencyKey: key, requestDigest: digest('canonical request') };
const rejects = (promise, code) => assert.rejects(promise, (error) => error.code === code);

(async () => {
	const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'relay-job-store-tests-'));
	const stores = new Set();
	const open = async (name, options = {}) => { const store = await RenderJobStore.open({ root: path.join(root, name), ...options }); stores.add(store); return store; };
	const close = async (store) => { await store.close(); stores.delete(store); };
	try {
		let store = await open('basic');
		await rejects(RenderJobStore.open({ root: store.root }), 'STORE_LOCKED');
		const claims = await Promise.all(Array.from({ length: 32 }, () => store.create(input)));
		assert.strictEqual(claims.filter((claim) => claim.created).length, 1);
		assert.strictEqual(new Set(claims.map((claim) => claim.job.id)).size, 1);
		const id = claims[0].job.id; const request = { principal: owner, id };
		await assert.rejects(store.create({ ...input, requestDigest: digest('different') }), (error) => error.code === 'IDEMPOTENCY_CONFLICT' && error.statusCode === 409);
		await rejects(store.get({ principal: 'someone else', id }), 'NOT_FOUND');
		await rejects(store.get({ principal: owner, id: '../escape' }), 'NOT_FOUND');
		const separate = await store.create({ ...input, principal: 'another authenticated principal' });
		assert.notStrictEqual(separate.job.id, id);
		const starts = await Promise.allSettled([store.start(request), store.start(request)]);
		assert.strictEqual(starts.filter((attempt) => attempt.status === 'fulfilled').length, 1);
		assert.strictEqual(starts.find((attempt) => attempt.status === 'rejected').reason.code, 'JOB_STATE_CONFLICT');
		assert.strictEqual(starts.find((attempt) => attempt.status === 'fulfilled').value.status, 'running');
		await rejects(store.start(request), 'JOB_STATE_CONFLICT');
		await rejects(store.cancel(request), 'JOB_STATE_CONFLICT');
		await rejects(store.close(), 'ACTIVE_JOBS');
		const completed = await store.finish({ ...request, status: 'done' }); assert.strictEqual(completed.status, 'done');
		await rejects(store.start(request), 'JOB_STATE_CONFLICT');
		await rejects(store.finish({ ...request, status: 'failed' }), 'JOB_STATE_CONFLICT');
		const third = await store.create({ ...input, idempotencyKey: 'failure-key' });
		await store.start({ principal: owner, id: third.job.id });
		const failure = await store.finish({ principal: owner, id: third.job.id, status: 'failed', errorCode: 'token-super-secret', message: 'Bearer token-super-secret C:\\private\\source' });
		assert.deepStrictEqual(failure.error, { code: 'execution_failed', message: 'The job failed.' });
		const cancelled = await store.cancel({ principal: 'another authenticated principal', id: separate.job.id }); assert.strictEqual(cancelled.status, 'cancelled');
		claims[0].job.id = 'tampered'; assert.strictEqual((await store.get(request)).id, id);
		await close(store);
		const files = await fsp.readdir(path.join(root, 'basic'));
		const persisted = (await Promise.all(files.map((name) => fsp.readFile(path.join(root, 'basic', name), 'utf8')))).join('');
		for (const secret of [owner, key, 'token-super-secret', 'C:\\private']) assert.ok(!persisted.includes(secret));
		store = await open('basic'); const restored = await store.create(input); assert.strictEqual(restored.created, false); assert.strictEqual(restored.job.id, id); assert.strictEqual(restored.job.status, 'done'); await close(store);
		const duplicateRoot = path.join(root, 'duplicate'); await fsp.mkdir(duplicateRoot);
		const originalRecord = JSON.parse(await fsp.readFile(path.join(root, 'basic', id + '.json'), 'utf8'));
		await fsp.writeFile(path.join(duplicateRoot, id + '.json'), JSON.stringify(originalRecord));
		const duplicateId = crypto.randomUUID(); await fsp.writeFile(path.join(duplicateRoot, duplicateId + '.json'), JSON.stringify({ ...originalRecord, id: duplicateId }));
		await rejects(RenderJobStore.open({ root: duplicateRoot }), 'CORRUPT_STORE');

		const recoveryCapability = Symbol('trusted coordinator recovery');
		let manifestClock = 2000000;
		const manifestOptions = { recoveryCapability, maxManifestUploadBytes: 16, now: () => manifestClock, ttlMs: 1000 };
		store = await open('manifests', manifestOptions);
		const encodeInput = { principal: owner, origin: 'https://render.example', idempotencyKey: 'encode-key', manifest: { version: 1, upload: { id: crypto.randomUUID(), sha256: digest('source upload'), size_bytes: 16 }, source_mime_type: 'video/mp4' } };
		const encodeClaims = await Promise.all(Array.from({ length: 8 }, () => store.createEncode(encodeInput)));
		assert.strictEqual(encodeClaims.filter((value) => value.created).length, 1);
		assert.strictEqual(new Set(encodeClaims.map((value) => value.job.id)).size, 1);
		const encoded = encodeClaims[0]; const encodeId = encoded.job.id;
		const encodeRequest = { principal: owner, origin: encodeInput.origin, id: encodeId };
		const normalized = (await store.getEncode(encodeRequest)).manifest;
		assert.deepStrictEqual(normalized, { ...encodeInput.manifest, preset: 'h264-nvenc', width: 1920, duration_seconds: 600 });
		assert.strictEqual((await store.createEncode({ ...encodeInput, manifest: normalized })).created, false);
		assert.strictEqual((await store.createEncode({ ...encodeInput, manifest: normalized })).job.id, encodeId);
		normalized.upload.sha256 = digest('mutated returned snapshot');
		assert.strictEqual((await store.getEncode(encodeRequest)).manifest.upload.sha256, encodeInput.manifest.upload.sha256);
		await rejects(store.createEncode({ ...encodeInput, manifest: { ...encodeInput.manifest, width: 1280 } }), 'IDEMPOTENCY_CONFLICT');
		await rejects(store.create({ ...input, idempotencyKey: 'encode-key' }), 'IDEMPOTENCY_CONFLICT');
		await rejects(store.getEncode({ ...encodeRequest, principal: 'another owner' }), 'NOT_FOUND');
		await rejects(store.getEncode({ ...encodeRequest, origin: 'https://other.example' }), 'NOT_FOUND');
		await rejects(store.start({ principal: owner, id: encodeId }), 'NOT_FOUND');
		await rejects(store.createEncode({ ...encodeInput, origin: 'https://other.example' }), 'NOT_FOUND');
		for (const manifest of [
			{ ...encodeInput.manifest, version: 2 }, { ...encodeInput.manifest, path: 'private-token' },
			{ ...encodeInput.manifest, upload: { ...encodeInput.manifest.upload, size_bytes: 17 } },
			{ ...encodeInput.manifest, upload: { ...encodeInput.manifest.upload, id: '../escape' } },
			{ ...encodeInput.manifest, upload: { ...encodeInput.manifest.upload, token: 'private-token' } },
			{ ...encodeInput.manifest, source_mime_type: 'application/zip' },
			{ ...encodeInput.manifest, preset: '__proto__' }, { ...encodeInput.manifest, width: '1280' },
			{ ...encodeInput.manifest, duration_seconds: 0.0000001 }, { ...encodeInput.manifest, duration_seconds: NaN },
		]) await rejects(store.createEncode({ ...encodeInput, manifest }), 'INVALID_ARGUMENT');
		await rejects(store.createEncode({ ...encodeInput, origin: 'https://render.example/path' }), 'INVALID_ARGUMENT');
		await rejects(store.createEncode({ ...encodeInput, token: 'private-token' }), 'INVALID_ARGUMENT');
		await rejects(store.listQueuedForRecovery(), 'NOT_FOUND');
		await rejects(store.listQueuedForRecovery({ capability: Symbol('trusted coordinator recovery') }), 'NOT_FOUND');
		await rejects(store.listQueuedForRecovery({ capability: recoveryCapability, limit: 65 }), 'INVALID_ARGUMENT');
		await rejects(store.listQueuedForRecovery({ capability: recoveryCapability, afterId: '../escape' }), 'INVALID_ARGUMENT');
		const nextEncode = await store.createEncode({ ...encodeInput, idempotencyKey: 'encode-next' });
		await store.create({ ...input, idempotencyKey: 'legacy-not-recoverable' });
		const page1 = await store.listQueuedForRecovery({ capability: recoveryCapability, limit: 1 });
		const page2 = await store.listQueuedForRecovery({ capability: recoveryCapability, limit: 1, afterId: page1.nextCursor });
		assert.strictEqual(page1.jobs.length, 1); assert.strictEqual(page2.jobs.length, 1); assert.strictEqual(page2.nextCursor, null);
		assert.notStrictEqual(page1.jobs[0].job.id, page2.jobs[0].job.id);
		assert.strictEqual(page1.jobs[0].owner.ownerHash.length, 64);
		assert.ok(!JSON.stringify(page1).includes(owner)); assert.ok(!JSON.stringify(page1).includes(encodeInput.origin));
		page1.jobs[0].manifest.width = 64;
		assert.strictEqual((await store.getEncode(encodeRequest)).manifest.width, 1920);
		await store.start(encodeRequest);
		assert.strictEqual((await store.listQueuedForRecovery({ capability: recoveryCapability })).jobs.length, 1);
		await store.finish({ ...encodeRequest, status: 'done' });
		await close(store);
		const manifestRecordPath = path.join(root, 'manifests', encodeId + '.json');
		const manifestBytes = await fsp.readFile(manifestRecordPath, 'utf8');
		assert.ok(!manifestBytes.includes(owner)); assert.ok(!manifestBytes.includes(encodeInput.origin));
		assert.ok(!manifestBytes.includes('private-token'));
		store = await open('manifests', manifestOptions);
		assert.deepStrictEqual((await store.getEncode(encodeRequest)).manifest.upload, encodeInput.manifest.upload);
		manifestClock += 1000; await store.cleanup();
		assert.strictEqual((await store.getEncode(encodeRequest)).manifest, null);
		assert.strictEqual((await store.createEncode(encodeInput)).job.expired, true);
		assert.strictEqual((await store.listQueuedForRecovery({ capability: recoveryCapability })).jobs.length, 0);
		assert.strictEqual((await store.getEncode({ ...encodeRequest, id: nextEncode.job.id })).manifest, null);
		await rejects(store.createEncode({ ...encodeInput, manifest: { ...encodeInput.manifest, width: 1280 } }), 'IDEMPOTENCY_CONFLICT'); await close(store);
		const tombstoneBytes = await fsp.readFile(manifestRecordPath, 'utf8'); assert.ok(!tombstoneBytes.includes('manifest')); assert.ok(!tombstoneBytes.includes(encodeInput.manifest.upload.id));

		// Manifest tampering on disk must not silently change recovered work.
		store = await open('manifest-corrupt');
		const corruptClaim = await store.createEncode(encodeInput); await close(store);
		const corruptManifestFile = path.join(root, 'manifest-corrupt', corruptClaim.job.id + '.json');
		const corruptManifestRecord = JSON.parse(await fsp.readFile(corruptManifestFile, 'utf8')); corruptManifestRecord.manifest.width = 1280;
		await fsp.writeFile(corruptManifestFile, JSON.stringify(corruptManifestRecord));
		await rejects(RenderJobStore.open({ root: path.join(root, 'manifest-corrupt') }), 'CORRUPT_STORE');

		let clock = 1000000;
		const expiryOptions = { ttlMs: 20, maxKeys: 3, now: () => clock };
		store = await open('expiry', expiryOptions);
		const queued = await store.create(input);
		const running = await store.create({ ...input, idempotencyKey: 'running' }); await store.start({ principal: owner, id: running.job.id });
		clock += 20; await store.cleanup();
		const expired = await store.create(input); assert.strictEqual(expired.created, false); assert.strictEqual(expired.job.id, queued.job.id); assert.strictEqual(expired.job.expired, true); assert.strictEqual(expired.job.status, 'cancelled');
		await rejects(store.start({ principal: owner, id: queued.job.id }), 'JOB_EXPIRED');
		await rejects(store.create({ ...input, requestDigest: digest('changed after expiry') }), 'IDEMPOTENCY_CONFLICT');
		const activeExpired = await store.get({ principal: owner, id: running.job.id }); assert.strictEqual(activeExpired.status, 'running'); assert.strictEqual(activeExpired.expired, false); assert.strictEqual(activeExpired.ttlElapsed, true);
		const stopped = await store.finish({ principal: owner, id: running.job.id, status: 'cancelled' }); assert.strictEqual(stopped.expired, true);
		await store.create({ ...input, idempotencyKey: 'last-key' });
		await rejects(store.create({ ...input, idempotencyKey: 'capacity-exhausted' }), 'LIMIT_EXCEEDED'); await close(store);
		store = await open('expiry', expiryOptions); assert.strictEqual((await store.create(input)).job.id, queued.job.id); await close(store);

		store = await open('quota', { maxActive: 2, maxPrincipalActive: 1, maxPrincipalKeys: 2 });
		const quotaJob = await store.create(input);
		await rejects(store.create({ ...input, idempotencyKey: 'active-limit' }), 'LIMIT_EXCEEDED');
		await store.cancel({ principal: owner, id: quotaJob.job.id });
		const quotaSecond = await store.create({ ...input, idempotencyKey: 'second' }); await store.cancel({ principal: owner, id: quotaSecond.job.id });
		await rejects(store.create({ ...input, idempotencyKey: 'lifetime-limit' }), 'LIMIT_EXCEEDED'); await close(store);

		// A rename that commits and then reports failure is an ambiguous commit.
		// Poisoning prevents a second claim until disk recovery rebuilds the index.
		store = await open('ambiguous'); const rename = fsp.rename;
		fsp.rename = async (...args) => { await rename(...args); throw new Error('private path and secret'); };
		try { await assert.rejects(store.create(input), (error) => error.code === 'STORE_IO' && !error.message.includes('secret')); }
		finally { fsp.rename = rename; }
		await rejects(store.create(input), 'STORE_NEEDS_RECOVERY'); await close(store);
		store = await open('ambiguous'); assert.strictEqual((await store.create(input)).created, false); await close(store);
		store = await open('manifest-ambiguous');
		fsp.rename = async (...args) => { await rename(...args); throw new Error('private path and token'); };
		try { await rejects(store.createEncode(encodeInput), 'STORE_IO'); } finally { fsp.rename = rename; }
		await rejects(store.createEncode(encodeInput), 'STORE_NEEDS_RECOVERY'); await close(store);
		store = await open('manifest-ambiguous');
		const uncertainManifest = await store.createEncode(encodeInput); assert.strictEqual(uncertainManifest.created, false);
		assert.deepStrictEqual((await store.getEncode({ principal: owner, origin: encodeInput.origin, id: uncertainManifest.job.id })).manifest.upload, encodeInput.manifest.upload); await close(store);

		// A real owner exits without close after committing running. Manual lock
		// removal is permitted here only after spawnSync proves its exit.
		const modulePath = require.resolve('../src/render-job-store');
		const childScript = `const {RenderJobStore}=require(${JSON.stringify(modulePath)}); (async()=>{const store=await RenderJobStore.open({root:process.argv[1]});const value=await store.create(${JSON.stringify(input)});if(process.argv[2]==='running')await store.start({principal:${JSON.stringify(owner)},id:value.job.id});process.stdout.write(value.job.id);})().catch(()=>process.exitCode=1);`;
		for (const state of ['running', 'queued']) {
			const crashedRoot = path.join(root, 'crashed-' + state);
			const child = spawnSync(process.execPath, ['-e', childScript, crashedRoot, state], { encoding: 'utf8', shell: false, windowsHide: true, timeout: 10000 });
			assert.ifError(child.error); assert.strictEqual(child.status, 0, child.stderr);
			await rejects(RenderJobStore.open({ root: crashedRoot }), 'STORE_LOCKED'); await fsp.unlink(path.join(crashedRoot, '.owner-lock'));
			store = await RenderJobStore.open({ root: crashedRoot }); stores.add(store);
			const recovered = await store.create(input); assert.strictEqual(recovered.created, false); assert.strictEqual(recovered.job.id, child.stdout);
			if (state === 'running') {
				assert.strictEqual(recovered.job.status, 'failed'); assert.strictEqual(recovered.job.error.code, 'interrupted_execution');
				await rejects(store.start({ principal: owner, id: recovered.job.id }), 'JOB_STATE_CONFLICT');
			} else {
				assert.strictEqual(recovered.job.status, 'queued'); await store.start({ principal: owner, id: recovered.job.id }); await store.finish({ principal: owner, id: recovered.job.id, status: 'done' });
			}
			await close(store);
		}
		const encodeChildScript = `const {RenderJobStore}=require(${JSON.stringify(modulePath)}); (async()=>{const store=await RenderJobStore.open({root:process.argv[1]});const value=await store.createEncode(${JSON.stringify(encodeInput)});if(process.argv[2]==='running')await store.start({principal:${JSON.stringify(owner)},origin:${JSON.stringify(encodeInput.origin)},id:value.job.id});process.stdout.write(value.job.id);})().catch(()=>process.exitCode=1);`;
		for (const state of ['queued', 'running']) {
			const crashedRoot = path.join(root, 'encode-crashed-' + state);
			const child = spawnSync(process.execPath, ['-e', encodeChildScript, crashedRoot, state], { encoding: 'utf8', shell: false, windowsHide: true, timeout: 10000 });
			assert.ifError(child.error); assert.strictEqual(child.status, 0, child.stderr);
			await rejects(RenderJobStore.open({ root: crashedRoot }), 'STORE_LOCKED'); await fsp.unlink(path.join(crashedRoot, '.owner-lock'));
			store = await RenderJobStore.open({ root: crashedRoot, recoveryCapability }); stores.add(store);
			const restored = await store.createEncode(encodeInput); assert.strictEqual(restored.created, false); assert.strictEqual(restored.job.id, child.stdout);
			const recoveryPage = await store.listQueuedForRecovery({ capability: recoveryCapability });
			assert.strictEqual(recoveryPage.jobs.length, state === 'queued' ? 1 : 0);
			const recoveredRequest = { principal: owner, origin: encodeInput.origin, id: child.stdout };
			assert.deepStrictEqual((await store.getEncode(recoveredRequest)).manifest.upload, encodeInput.manifest.upload);
			if (state === 'running') assert.strictEqual(restored.job.error.code, 'interrupted_execution');
			else await store.cancel(recoveredRequest);
			await close(store);
		}

		const corruptRoot = path.join(root, 'corrupt'); await fsp.mkdir(corruptRoot); await fsp.writeFile(path.join(corruptRoot, crypto.randomUUID() + '.json'), '{}');
		await rejects(RenderJobStore.open({ root: corruptRoot }), 'CORRUPT_STORE');
		assert.strictEqual(fs.existsSync(path.join(corruptRoot, '.owner-lock')), false);
		console.log('render job store tests passed');
	} finally {
		for (const store of stores) { try { await store.close(); } catch (error) {} }
		await fsp.rm(root, { recursive: true, force: true });
	}
})().catch((error) => { console.error(error); process.exitCode = 1; });

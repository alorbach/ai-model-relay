'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createLocalEncode, validatePayload, encodeArguments } = require('../src/local-encode');
const { JobManager } = require('../src/job-manager');

const payload = { source_mime_type: 'video/mp4', source_base64: Buffer.from('source').toString('base64') };
const tick = () => new Promise((resolve) => setImmediate(resolve));

(async () => {
	for (const extra of [{ url: 'http://localhost/private' }, { args: ['-i', 'secret'] }, { preset: '__proto__' }, { width: '1920' }, { duration_seconds: Infinity }, { source_base64: '!abc' }]) {
		assert.strictEqual(validatePayload({ ...payload, ...extra }).success, false);
	}
	const args = encodeArguments('source.mp4', 'output.mp4', validatePayload(payload));
	assert.strictEqual(args[args.indexOf('-protocol_whitelist') + 1], 'file');
	assert.strictEqual(args[args.indexOf('-enable_drefs') + 1], '0');
	assert.strictEqual(args[args.indexOf('-max_pixels') + 1], String(3840 * 2160));
	assert.strictEqual(args[args.indexOf('-filter_threads') + 1], '2');
	assert.strictEqual(args[args.indexOf('-vf') + 1], 'scale=1920:2160:force_original_aspect_ratio=decrease:force_divisible_by=2');
	assert.strictEqual((await createLocalEncode({ executable: '' }).run(payload)).code, 'ffmpeg_not_configured');
	let directory;
	const encode = createLocalEncode({ executable: process.execPath, spawn: (executable, invocation, options) => {
		assert.strictEqual(options.shell, false);
		assert.strictEqual(options.windowsHide, true);
		directory = options.cwd;
		assert.strictEqual(fs.readFileSync(path.join(directory, 'source.mp4'), 'utf8'), 'source');
		assert.strictEqual(invocation[invocation.length - 1], 'pipe:3');
		assert.strictEqual(invocation.includes('-fs'), false);
		const child = new EventEmitter();
		child.stdout = new PassThrough(); child.stderr = new PassThrough();
		child.stdio = [null, child.stdout, child.stderr, new PassThrough()];
		setImmediate(() => { child.stdio[3].write('encoded'); child.stdout.write('out_time_us=300000000\n'); child.emit('close', 0); });
		return child;
	} });
	const progress = [];
	const result = await encode.run(payload, { setProgress: (value) => progress.push(value) });
	assert.strictEqual(result.success, true);
	assert.strictEqual(result.artifact.bytes.toString(), 'encoded');
	assert.deepStrictEqual(progress, [50, 100]);
	assert.strictEqual(fs.existsSync(directory), false);
	for (const reason of ['cancel', 'timeout', 'failed', 'output_limit']) {
		const controller = new AbortController();
		// Only the timeout case races the clock. Give event-driven failures room
		// for stream delivery and the 64 MiB allocation on a busy test machine.
		const timeoutMs = reason === 'timeout' ? 10 : 10000;
		const worker = createLocalEncode({ executable: process.execPath, timeoutMs, spawn: () => {
			const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
			child.stdio = [null, child.stdout, child.stderr, new PassThrough()];
			child.kill = () => setImmediate(() => child.emit('close', 1));
			if (reason === 'cancel') setImmediate(() => controller.abort());
			if (reason === 'failed') setImmediate(() => child.emit('close', 1));
			if (reason === 'output_limit') setImmediate(() => child.stdio[3].write(Buffer.alloc(64 * 1024 * 1024 + 1)));
			return child;
		} });
		const failed = await worker.run(payload, { signal: controller.signal });
		assert.strictEqual(failed.code, { cancel: 'local_job_cancelled', timeout: 'encode_timeout', failed: 'encode_failed', output_limit: 'encode_output_limit' }[reason]);
	}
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
	console.log('local encode tests passed');
})().catch((error) => { console.error(error); process.exitCode = 1; });

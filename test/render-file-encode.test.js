'use strict';

const assert = require('assert');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createRenderFileEncode } = require('../src/render-file-encode');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
	const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'relay-file-encode-test-'));
	try {
		async function workspace() {
			const id = crypto.randomUUID(); await fsp.mkdir(path.join(root, id)); await fsp.writeFile(path.join(root, id, 'source.mp4'), 'original source');
			return { workspace_id: id, source_mime_type: 'video/mp4', duration_seconds: 1, width: 640 };
		}
		function fixture(kind, extra = {}) {
			let child; let closeObserved = false; let killFinished = false;
			const runner = createRenderFileEncode({ workspaceRoot: root, executable: process.execPath, timeoutMs: kind === 'timeout' ? 10 : 1000, maxOutputBytes: 8192, ...extra,
				spawn: (executable, args, options) => {
					assert.strictEqual(options.shell, false); assert.strictEqual(options.windowsHide, true);
					assert.strictEqual(args[args.indexOf('-max_pixels') + 1], String(3840 * 2160));
					assert.strictEqual(args[args.indexOf('-protocol_whitelist') + 1], 'file');
					assert.strictEqual(args[args.indexOf('-enable_drefs') + 1], '0');
					assert.strictEqual(args[args.indexOf('-filter_threads') + 1], '2');
					assert.strictEqual(args[args.length - 1], 'pipe:3');
					child = new EventEmitter(); child.stdout = new PassThrough(); child.stdio = [null, child.stdout, null, new PassThrough()];
					child.once('close', () => { closeObserved = true; });
					setImmediate(() => {
						if (kind === 'quota') child.stdio[3].write(Buffer.alloc(8193));
						if (kind === 'success') { child.stdio[3].end('encoded bytes'); child.stdout.end('out_time_us=500000\n'); child.emit('close', 0); }
						if (kind === 'failed') { child.stdio[3].end('partial'); child.emit('close', 1); }
						if (kind === 'no-output') { child.stdio[3].end(); child.emit('close', 0); }
						if (kind === 'error') { child.stdio[3].end(); child.emit('error', new Error('private-path-token-secret')); child.emit('close', -1); }
					});
					return child;
				},
				terminate: async () => { child.stdio[3].destroy(); child.emit('close', 1); await wait(20); killFinished = true; return kind !== 'unconfirmed'; },
			});
			return { runner, closed: () => closeObserved, killed: () => killFinished };
		}
		const success = fixture('success'); const source = await workspace(); const progress = [];
		const result = await success.runner.run(source, { setProgress: (value) => progress.push(value) });
		assert.strictEqual(result.success, true); assert.strictEqual(success.closed(), true); assert.strictEqual(result.termination_confirmed, true);
		assert.deepStrictEqual(progress, [50, 100]);
		assert.strictEqual(result.output.size_bytes, 13); assert.ok(!JSON.stringify(result).includes(root));
		assert.strictEqual(await fsp.readFile(path.join(root, source.workspace_id, result.output.relative_path), 'utf8'), 'encoded bytes');
		assert.strictEqual(await fsp.readFile(path.join(root, source.workspace_id, 'source.mp4'), 'utf8'), 'original source');
		assert.strictEqual((await success.runner.run(source)).code, 'file_encode_output_reserved');
		for (const invalid of [{ ...source, workspace_id: '../escape' }, { ...source, input: 'C:\\secret' }, { ...source, args: ['-i', 'secret'] }, { ...source, width: 3850 }]) assert.strictEqual((await success.runner.run(invalid)).category, 'validation');
		for (const kind of ['quota', 'timeout', 'failed', 'no-output', 'error', 'cancel', 'unconfirmed']) {
			const input = await workspace(); const scenario = fixture(kind); const controller = new AbortController();
			const task = scenario.runner.run(input, { signal: controller.signal });
			if (kind === 'cancel' || kind === 'unconfirmed') { await wait(20); controller.abort(); }
			const outcome = await task;
			assert.strictEqual(outcome.success, false, kind); assert.strictEqual(scenario.closed(), true, kind);
			if (['quota', 'timeout', 'cancel', 'unconfirmed'].includes(kind)) assert.strictEqual(scenario.killed(), true, 'Process-tree stop must finish before the runner settles.');
			assert.strictEqual(outcome.code, { quota: 'file_encode_output_limit', timeout: 'file_encode_timeout', failed: 'file_encode_failed', 'no-output': 'file_encode_output_failed', error: 'file_encode_failed', cancel: 'local_job_cancelled', unconfirmed: 'file_encode_termination_unconfirmed' }[kind]);
			if (kind === 'unconfirmed') assert.strictEqual(outcome.termination_confirmed, false);
			assert.ok(!JSON.stringify(outcome).includes('secret'));
			assert.strictEqual(fs.existsSync(path.join(root, input.workspace_id, 'encode-output')), false, kind);
			assert.strictEqual(await fsp.readFile(path.join(root, input.workspace_id, 'source.mp4'), 'utf8'), 'original source');
		}
		// A hard-linked source is not a coordinator-created private file.
		const linked = await workspace(); const linkedSource = path.join(root, linked.workspace_id, 'source.mp4');
		await fsp.unlink(linkedSource); await fsp.link(path.join(root, source.workspace_id, 'source.mp4'), linkedSource);
		assert.strictEqual((await success.runner.run(linked)).code, 'file_encode_source_invalid');
		// Exercise the real native termination helper, not an injected terminate
		// hook. taskkill sees an impossible live PID and fails on Windows; the
		// fallback child.kill is observed but deliberately emits no close event.
		const nativeInput = await workspace(); let fallbackKills = 0;
		const native = createRenderFileEncode({ workspaceRoot: root, executable: process.execPath, timeoutMs: 10, stopGraceMs: 25,
			spawn: () => {
				const child = new EventEmitter(); child.pid = 2147483647;
				child.stdout = new PassThrough(); child.stdio = [null, child.stdout, null, new PassThrough()];
				child.kill = () => { fallbackKills++; return false; };
				return child;
			},
		});
		const nativeStarted = Date.now(); const nativeFailure = await native.run(nativeInput);
		assert.ok(Date.now() - nativeStarted < 10000, 'Unconfirmed native termination must return a bounded failure.');
		assert.strictEqual(nativeFailure.code, 'file_encode_termination_unconfirmed');
		assert.strictEqual(nativeFailure.termination_confirmed, false);
		if (process.platform === 'win32') assert.ok(fallbackKills > 0, 'Nonzero taskkill exit must attempt direct child termination.');
		assert.strictEqual(fs.existsSync(path.join(root, nativeInput.workspace_id, 'encode-output')), false);
		console.log('render file encode tests passed');
	} finally { await fsp.rm(root, { recursive: true, force: true }); }
})().catch((error) => { console.error(error); process.exitCode = 1; });

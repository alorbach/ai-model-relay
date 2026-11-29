'use strict';
const assert = require('assert');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough, Readable } = require('stream');
const { createBlenderSandbox, validatePng } = require('../src/render-blender-sandbox');
const { deflateSync } = require('zlib');
function chunk(type, body) {
	const result = Buffer.alloc(12 + body.length); result.writeUInt32BE(body.length); result.write(type, 4); body.copy(result, 8);
	let crc = 0xffffffff;
	for (const byte of result.subarray(4, result.length - 4)) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
	result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4); return result;
}
function pngFixture(extra = [], imageData = deflateSync(Buffer.alloc((256 * 4 + 1) * 256)), size = 256, channels = 4) {
	const header = Buffer.alloc(13); header.writeUInt32BE(size); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = channels === 4 ? 6 : 2;
	return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), ...extra, chunk('IDAT', imageData), chunk('IEND', Buffer.alloc(0))]);
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
	const id = crypto.randomUUID();
	const blocked = createBlenderSandbox({ spawn: () => { throw new Error('Docker must not run without operator configuration'); } });
	assert.strictEqual((await blocked.run({ workspace_id: id })).code, 'blender_untrusted_python_gpu_isolation_unavailable');
	assert.strictEqual((await blocked.run({ workspace_id: id, labTrustedPythonOnly: true })).code, 'blender_payload_invalid');
	const valid = pngFixture(); assert.deepStrictEqual(validatePng(valid, 256), valid);
	const metadata = pngFixture([chunk('eXIf', Buffer.from('untrusted metadata'))]); assert.deepStrictEqual(validatePng(metadata, 256), valid);
	const corrupt = Buffer.from(valid); corrupt[corrupt.length - 1] ^= 1;
	for (const invalid of [Buffer.alloc(33), corrupt, valid.subarray(0, valid.length - 12), Buffer.concat([valid, Buffer.from('tail')]), pngFixture([chunk('ABCD', Buffer.alloc(0))])]) assert.throws(() => validatePng(invalid, 256));
	assert.throws(() => validatePng(valid, 512));
	const badFilter = Buffer.alloc((256 * 4 + 1) * 256); badFilter[0] = 5;
	for (const compressed of [Buffer.from('not-zlib'), deflateSync(Buffer.alloc(1)), deflateSync(Buffer.alloc(2 * 1024 * 1024)), deflateSync(badFilter), Buffer.concat([deflateSync(Buffer.alloc((256 * 4 + 1) * 256)), Buffer.from('tail')])]) assert.throws(() => validatePng(pngFixture([], compressed), 256));
	for (const payload of [{ workspace_id: '../escape' }, { workspace_id: id, backend: 'optix' }, { workspace_id: id, backend: 'eevee' }, { workspace_id: id, args: ['evil'] }, { workspace_id: id, size: 8192 }, { workspace_id: id, frames: 4 }, { workspace_id: id, workspaceRoot: '/secrets' }]) assert.strictEqual((await blocked.run(payload)).code, 'blender_payload_invalid');
	try {
		function fixture(kind, { pngs = [pngFixture()], memoryBytes = 5 * 1024 ** 3, log = '' } = {}) {
			const calls = []; let removed = false; let runningChild;
			const spawn = (command, args, options) => {
				assert.strictEqual(command, process.execPath); assert.strictEqual(args[0], '--host'); args = args.slice(2); assert.strictEqual(options.shell, false);
				assert.strictEqual(options.env.DOCKER_HOST, undefined); assert.strictEqual(options.env.DOCKER_CONFIG, '/nonexistent');
				calls.push(args);
				const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => { if (kind !== 'cancel-no-close') setImmediate(() => child.emit('close', -1)); return true; };
				setImmediate(() => {
					if (args[1] === 'create') {
						for (const token of ['--read-only', '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--pids-limit', '128', '--log-driver', 'none', '--pull', 'never']) assert.ok(args.includes(token), token);
						for (const flag of ['--memory', '--memory-swap']) assert.strictEqual(args[args.indexOf(flag) + 1], String(memoryBytes));
						assert.strictEqual(args.filter(v => v.startsWith('type=bind')).length, 0);
						assert.ok(!args.includes('--mount')); assert.ok(!args.includes('--volume')); assert.ok(args.includes('--interactive'));
						assert.ok(!args.includes('--privileged')); assert.ok(!args.includes('seccomp=unconfined'));
						child.stdout.end('a'.repeat(64) + '\n'); child.emit('close', 0);
					} else if (args[1] === 'start') {
						runningChild = child;
						if (kind === 'hang' || kind === 'cancel' || kind === 'cancel-no-close') return;
						const marker = pngs.map((png, i) => 'RELAY_FRAME:' + JSON.stringify({ index: i + 1, data: png.toString('base64') }) + '\n').join('') + log;
						if (kind === 'output-limit') child.stdout.end(Buffer.alloc(8 * 1024 * 1024 + 1));
						else child.stdout.end(kind === 'duplicate' ? marker + marker : kind === 'missing' ? '' : marker);
						child.emit('close', 0);
					} else if (args[1] === 'inspect') {
						child.stdout.end(JSON.stringify({ Status: 'exited', Running: kind === 'running', ExitCode: 0, OOMKilled: false })); child.emit('close', 0);
					} else if (args[1] === 'rm') {
						assert.ok(args.includes('--force'));
						setTimeout(() => { removed = kind !== 'unconfirmed'; child.stdout.end(removed ? args.at(-1) + '\n' : ''); child.emit('close', removed ? 0 : 1); }, 30);
					} else if (args[1] === 'ls') { child.stdout.end(); child.emit('close', 1); }
					else throw new Error('unexpected CLI operation');
				});
				return child;
			};
			return { runner: createBlenderSandbox({ labTrustedPythonOnly: true, openScene: async sceneId => { assert.strictEqual(sceneId, id); return Readable.from(['own synthetic scene']); }, dockerExecutable: process.execPath, imageId: 'sha256:' + 'b'.repeat(64), timeoutMs: kind === 'hang' ? 20 : 1000, spawn }), calls, removed: () => removed, started: () => !!runningChild };
		}
		// Incompressible RGB frames fit individually under 1MiB, but their sum does not.
		const raw = crypto.randomBytes((512 * 3 + 1) * 512);
		for (let row = 0; row < 512; row++) raw[row * (512 * 3 + 1)] = 0;
		const largePng = pngFixture([], deflateSync(raw), 512, 3);
		const decodedBytes = largePng.length * 2;
		assert.ok(largePng.length < 1024 ** 2 && decodedBytes > 1024 ** 2);
		assert.ok(2 * largePng.toString('base64').length > decodedBytes);
		const singleScenario = fixture('success', { pngs: [largePng] });
		const single = await singleScenario.runner.run({ workspace_id: id, size: 512 }, {}, undefined, { max_output_bytes: 1024 ** 2 });
		assert.strictEqual(single.success, true); assert.strictEqual(single.frames[0].data.length, largePng.length);
		assert.strictEqual(singleScenario.removed(), true);
		for (const maxOutputBytes of [1024 ** 2, decodedBytes - 1, decodedBytes, 40 * 1024 ** 3]) {
			const memoryBytes = maxOutputBytes === decodedBytes ? 16 * 1024 ** 3 : 5 * 1024 ** 3;
			const scenario = fixture('success', { pngs: [largePng, largePng], memoryBytes });
			const limits = { memory_bytes: memoryBytes, max_output_bytes: maxOutputBytes };
			const pending = scenario.runner.run({ workspace_id: id, frames: 2, size: 512 }, {}, undefined, limits);
			limits.memory_bytes = 6 * 1024 ** 3; limits.max_output_bytes = 1024 ** 2;
			const result = await pending;
			assert.strictEqual(result.success, decodedBytes <= maxOutputBytes);
			if (result.success) assert.strictEqual(result.frames.reduce((sum, frame) => sum + frame.data.length, 0), decodedBytes);
			else { assert.strictEqual(result.code, 'blender_output_limit'); assert.strictEqual(result.frames, undefined); }
			assert.strictEqual(scenario.removed(), true);
		}
		// Metadata and base64/log overhead do not consume the decoded PNG allowance.
		const decorated = pngFixture([chunk('tEXt', Buffer.alloc(900 * 1024))]);
		const metadataScenario = fixture('success', { pngs: [decorated], log: 'ordinary logs\n'.repeat(100) });
		const clean = await metadataScenario.runner.run({ workspace_id: id }, {}, undefined, { max_output_bytes: 1024 ** 2 });
		assert.strictEqual(clean.success, true); assert.deepStrictEqual(clean.frames[0].data, valid);
		assert.strictEqual(metadataScenario.removed(), true);
		const wireScenario = fixture('success', { log: 'x'.repeat(8 * 1024 ** 2) });
		const wireResult = await wireScenario.runner.run({ workspace_id: id }, {}, undefined, { max_output_bytes: 40 * 1024 ** 3 });
		assert.strictEqual(wireResult.code, 'blender_output_limit'); assert.strictEqual(wireScenario.removed(), true);
		for (const kind of ['success', 'hang', 'cancel', 'cancel-no-close', 'running', 'unconfirmed', 'duplicate', 'missing', 'output-limit']) {
			const scenario = fixture(kind); const controller = new AbortController();
			const pending = scenario.runner.run({ workspace_id: id }, { signal: controller.signal });
			if (kind === 'cancel' || kind === 'cancel-no-close') { while (!scenario.started()) await wait(1); controller.abort(); }
			const result = await pending;
			assert.strictEqual(result.success, kind === 'success', kind);
			assert.strictEqual(result.termination_confirmed, kind !== 'unconfirmed', kind);
			assert.strictEqual(scenario.removed(), kind !== 'unconfirmed', 'must await complete-container removal');
			if (kind === 'success') { assert.strictEqual(result.frames.length, 1); assert.ok(Buffer.isBuffer(result.frames[0].data)); }
			if (kind === 'unconfirmed') { assert.strictEqual((await scenario.runner.run({ workspace_id: id })).code, 'blender_termination_quarantined'); assert.strictEqual(scenario.runner.availability().quarantined, true); }
		}
		let calls = 0;
		const oversized = createBlenderSandbox({ labTrustedPythonOnly: true, dockerExecutable: process.execPath, imageId: 'sha256:' + 'c'.repeat(64), openScene: () => Readable.from([Buffer.alloc(256 * 1024 + 1)]), spawn: () => { calls++; throw new Error('must not spawn'); } });
		assert.strictEqual((await oversized.run({ workspace_id: id })).success, false); assert.strictEqual(calls, 0);
		const controller = new AbortController();
		const waiting = createBlenderSandbox({ labTrustedPythonOnly: true, dockerExecutable: process.execPath, imageId: 'sha256:' + 'c'.repeat(64), openScene: () => new Promise(() => {}), spawn: () => { calls++; throw new Error('must not spawn'); } });
		const pending = waiting.run({ workspace_id: id }, { signal: controller.signal }); controller.abort();
		assert.strictEqual((await pending).termination_confirmed, true); assert.strictEqual(calls, 0);
		console.log('render-blender-sandbox: strict payloads, no host mounts, bounded stdin/stdout, fixed Docker arguments, timeout/cancel, daemon removal and lane quarantine passed.');
	} finally { /* No host files or Docker containers are created by these mocks. */ }
})().catch(error => { console.error(error); process.exitCode = 1; });

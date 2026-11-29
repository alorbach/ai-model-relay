'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createRenderCapabilities, boundedProbe } = require('../src/render-capabilities');
const { createServer } = require('../src/server');

(async () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-capabilities-test-'));
	try {
		const packageDir = path.join(directory, 'node_modules', '@remotion', 'renderer');
		fs.mkdirSync(packageDir, { recursive: true });
		fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: '@remotion/renderer', version: '4.0.0', secret: 'hidden' }));
		let now = 100000;
		const calls = [];
		const capabilities = createRenderCapabilities({
			env: { PATH: '', PRIVATE_TOKEN: 'hidden' }, now: () => now,
			blenderPath: process.execPath, nodePath: process.execPath, ffmpegPath: process.execPath, nvidiaSmiPath: process.execPath,
			remotionRoot: directory, asr: { settings: () => ({}), venvPythonPath: () => process.execPath },
			cachedCapabilities: () => ({ last_checked: 'earlier', backends: [{ id: 'local-upscale', ready: true, secret: 'hidden', models: [{ id: 'x2', installed: true, manifest_valid: true, checkout_valid: true, model_path: 'private' }] }] }),
			probe: async (command, args) => {
				calls.push({ command, args });
				let stdout = '';
				if (args.includes('--factory-startup')) stdout = 'Blender 4.5.0\n';
				else if (args[0] === '--version') stdout = 'v22.0.0\n';
				else if (args.includes('-version')) stdout = 'ffmpeg version 8.0\n';
				else if (args.includes('-encoders')) stdout = 'V..... h264_nvenc\n V..... hevc_nvenc\n';
				else if (args[0].startsWith('--query-gpu')) stdout = '0, NVIDIA RTX 4090, 24564, 20123, 600.1\n';
				else if (args.includes('-I')) stdout = JSON.stringify({ whisperx: { present: true, version: '3.7.0' }, faster_whisper: { present: true, version: '1.2.0' } });
				return { state: 'detected', stdout };
			},
		});
		const [snapshot, concurrent] = await Promise.all([capabilities.snapshot(), capabilities.snapshot()]);
		assert.strictEqual(calls.length, 6);
		assert.strictEqual(snapshot, concurrent);
		assert.strictEqual(snapshot.blender.execution_ready, false);
		assert.strictEqual(snapshot.sandbox.available, false);
		assert.deepStrictEqual(snapshot.ffmpeg.nvenc.listed_encoders, ['h264_nvenc', 'hevc_nvenc']);
		assert.strictEqual(snapshot.ffmpeg.nvenc.encode_validated, false);
		assert.strictEqual(snapshot.asr.whisperx.present, true);
		assert.strictEqual(snapshot.asr.faster_whisper.cuda_validated, false);
		assert.strictEqual(snapshot.remotion.renderer_package_present, true);
		assert.strictEqual(snapshot.gpu.devices[0].free_mb, 20123);
		assert.strictEqual(snapshot.upscale.cached_ready, true);
		assert.strictEqual(snapshot.upscale.job_validated, false);
		assert.ok(!JSON.stringify(snapshot).includes(process.execPath));
		assert.ok(!JSON.stringify(snapshot).includes(directory));
		assert.ok(!JSON.stringify(snapshot).includes('hidden'));
		await capabilities.snapshot(); assert.strictEqual(calls.length, 6);
		now += 16000; await capabilities.snapshot(); assert.strictEqual(calls.length, 12);
		const absent = await createRenderCapabilities({ env: { PATH: '' }, asr: { settings: () => ({}), venvPythonPath: () => '' } }).snapshot();
		assert.strictEqual(absent.blender.detected, false);
		assert.strictEqual(absent.blender.source, 'not_configured');
		assert.strictEqual(absent.asr.faster_whisper.present, false);

		for (const kind of ['timeout', 'output']) {
			let killed = false;
			const probe = await boundedProbe(process.execPath, ['--version'], { timeoutMs: 5, spawn: (command, args, options) => {
				assert.strictEqual(options.shell, false); assert.strictEqual(options.windowsHide, true);
				const child = new EventEmitter(); child.stdout = new PassThrough(); child.kill = () => { killed = true; };
				if (kind === 'output') setImmediate(() => child.stdout.write(Buffer.alloc(65537)));
				return child;
			} });
			assert.strictEqual(killed, true);
			assert.strictEqual(probe.state, kind === 'timeout' ? 'probe_timeout' : 'probe_output_limit');
			assert.strictEqual(probe.stdout, '');
		}

		let reads = 0;
		const origin = 'http://127.0.0.1:8787';
		const server = createServer({ backgroundRefresh: false, backends: {}, statusCache: {}, renderCapabilities: { snapshot: async () => { reads += 1; return snapshot; } }, security: { isLocalAddress: () => true, normalizeOrigin: (value) => value || '', getPairing: () => ({ token: 'paired' }), validateBridgeToken: (value, token) => value === origin && token === 'paired' } });
		await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
		try {
			const request = (suffix = '', token = 'paired') => new Promise((resolve, reject) => {
				http.get({ hostname: '127.0.0.1', port: server.address().port, path: '/v1/relay/render/capabilities' + suffix, headers: { Origin: origin, 'X-Alorbach-Bridge-Token': token } }, (response) => {
					let body = ''; response.on('data', (chunk) => { body += chunk; }); response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(body) }));
				}).on('error', reject);
			});
			assert.strictEqual((await request('', 'wrong')).status, 403);
			assert.strictEqual((await request('?blender_path=anything')).status, 400);
			assert.strictEqual((await request('?bridge_token=paired')).status, 400);
			assert.strictEqual(reads, 0);
			assert.strictEqual((await request()).status, 200);
			assert.strictEqual(reads, 1);
		} finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
		console.log('render capability tests passed');
	} finally { fs.rmSync(directory, { recursive: true, force: true }); }
})().catch((error) => { console.error(error); process.exitCode = 1; });

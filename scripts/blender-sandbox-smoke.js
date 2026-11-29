'use strict';
// Explicit local operator smoke only; never imported by server or HTTP routes.
const assert = require('assert');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { spawn, spawnSync } = require('child_process');
const { createBlenderSandbox } = require('../src/render-blender-sandbox');
(async () => {
	const dockerExecutable = process.env.RELAY_SMOKE_DOCKER;
	const imageId = process.env.RELAY_SMOKE_IMAGE;
	if (!dockerExecutable || !imageId) throw new Error('Set operator RELAY_SMOKE_DOCKER absolute executable and RELAY_SMOKE_IMAGE immutable sha256 ID.');
	const outputRoot = process.env.RELAY_SMOKE_OUTPUT;
	if (!outputRoot || !path.isAbsolute(outputRoot)) throw new Error('Set a dedicated absolute RELAY_SMOKE_OUTPUT path.');
	await fsp.mkdir(outputRoot, { recursive: true });
	const output = await fsp.mkdtemp(path.join(outputRoot, 'stdin-runner-smoke-'));
	const id = crypto.randomUUID();
	for (const mode of ['render', 'cancel', 'timeout']) {
		const controller = new AbortController();
		let containerName;
		// Fixed construction-time local lab option: never exposed as request data.
		const runner = createBlenderSandbox({ labTrustedPythonOnly: true, dockerExecutable, imageId, timeoutMs: mode === 'timeout' ? 400 : 10000,
			openScene: async requested => { assert.strictEqual(requested, id); return mode === 'render' ? fs.createReadStream(path.join(__dirname, '..', 'sandbox', 'blender', 'synthetic-scene.py')) : Readable.from(["import subprocess,time\nsubprocess.Popen(['/bin/sleep','60'])\ntime.sleep(60)\n"]); },
			spawn: (exe, args, options) => {
				if (args.includes('create')) containerName = args[args.indexOf('--name') + 1];
				if (mode === 'cancel' && args.includes('start')) setTimeout(() => controller.abort(), 400);
				return spawn(exe, args, options);
			},
		});
		const result = await runner.run({ workspace_id: id, frames: 2 }, { signal: controller.signal });
		assert.strictEqual(result.termination_confirmed, true, JSON.stringify(result));
		assert.strictEqual(result.success, mode === 'render', JSON.stringify(result));
		const host = process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
		const check = spawnSync(dockerExecutable, ['--host', host, 'container', 'inspect', containerName], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
		assert.notStrictEqual(check.status, 0); assert.match(check.stderr, /No such (object|container)/i, 'Daemon must confirm complete container absence.');
		if (mode === 'render') for (const frame of result.frames) await fsp.writeFile(path.join(output, `frame-${frame.index}.png`), frame.data, { flag: 'wx' });
		console.log(JSON.stringify({ mode, success: result.success, code: result.code || 'ok', termination_confirmed: result.termination_confirmed, frame_count: result.frames?.length || 0, container_removed: true }));
	}
	console.log(`Verified smoke output: ${output}`);
})().catch(error => { console.error(error.message); process.exitCode = 1; });

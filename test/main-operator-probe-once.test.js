'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const { createRequire } = require('module');
const path = require('path');
const vm = require('vm');

const probeFlag = 'AI_MODEL_RELAY_OPERATOR_REMOTION_GPU_PROBE_ONCE';
const asrProbeFlag = 'AI_MODEL_RELAY_OPERATOR_ASR_GPU_PROBE_ONCE';
const imageProbeFlag = 'AI_MODEL_RELAY_OPERATOR_IMAGE_UPSCALE_GPU_PROBE_ONCE';
const mediaProbeFlag = 'AI_MODEL_RELAY_OPERATOR_MEDIA_GPU_PROBES_ONCE';
const mainPath = require.resolve('../src/main.js');
const mainSource = fs.readFileSync(mainPath, 'utf8');
const requireFromMain = createRequire(mainPath);

async function launchTray(env, firstForkFailure, stopBridgeChild = async child => {
	child.emit('exit', 0);
	return { prepared: true };
}, login = {}) {
	const forkEnvironments = [];
	const children = [];
	let menu;
	let sessionWindow;
	let appQuits = 0;
	const app = Object.assign(new EventEmitter(), {
		whenReady: () => Promise.resolve(),
		getPath: () => login.directory,
		getLoginItemSettings: () => ({ openAtLogin: !!login.enabled }),
		setLoginItemSettings: ({ openAtLogin }) => { login.enabled = openAtLogin; },
		quit() {
			let prevented = false;
			app.emit('before-quit', { preventDefault: () => { prevented = true; } });
			if (!prevented) appQuits += 1;
		},
	});
	class FakeTray extends EventEmitter {
		setImage() {}
		setToolTip() {}
		setContextMenu(template) { menu = template; }
	}
	const replacements = new Map([
		['electron', {
			app,
			BaseWindow: class extends EventEmitter {
				constructor(options) {
					super();
					assert.equal(options.show, false);
					sessionWindow = this;
				}
			},
			Menu: { buildFromTemplate: (template) => template },
			nativeImage: { createFromPath: () => ({ isEmpty: () => false, resize: () => ({}) }) },
			Tray: FakeTray,
		}],
		['child_process', {
			fork(_script, _args, options) {
				forkEnvironments.push(options.env);
				const failure = forkEnvironments.length === 1 && firstForkFailure;
				if (failure === 'throw') throw new Error('fork failed');
				const child = new EventEmitter();
				child.send = () => {};
				children.push(child);
				if (failure === 'error') {
					queueMicrotask(() => child.emit('error', new Error('process could not be spawned')));
				} else {
					child.pid = 1000 + forkEnvironments.length;
					queueMicrotask(() => child.emit('message', { type: 'ready' }));
				}
				return child;
			},
		}],
		['./bridge-shutdown', { stopBridgeChild }],
		['./codex', {}],
		['./diagnostics', { appendLog() {}, safeError: (error) => error }],
		['./secure-pairing-code', { isSecureStorageAvailable: async () => false }],
		['./security', { getPairings: () => ({}), readState: () => ({}) }],
	]);
	vm.runInNewContext(mainSource, {
		__dirname: path.dirname(mainPath),
		require: (name) => replacements.has(name) ? replacements.get(name) : requireFromMain(name),
		process: { env, platform: 'win32', on() {} },
		setTimeout() {},
		setInterval: () => ({ unref() {} }),
	}, { filename: mainPath });
	await new Promise((resolve) => setImmediate(resolve));
	assert.strictEqual(forkEnvironments.length, 1);
	return {
		forkEnvironments,
		children,
		appQuits: () => appQuits,
		logOff: () => sessionWindow.emit('query-session-end'),
		setLogin: checked => menu.find(item => item.label === 'Launch on login').click({ checked }),
		quit: () => app.quit(),
		restart: () => menu.find((item) => item.label === 'Restart bridge').click(),
	};
}

async function testWindowsRestart() {
	let confirmStop;
	const delayed = await launchTray({}, undefined, child => {
		child.emit('exit', 0);
		return new Promise(resolve => { confirmStop = resolve; });
	});
	const restarting = delayed.restart();
	await delayed.restart();
	assert.equal(delayed.forkEnvironments.length, 1, 'The bridge root exit does not allow an early or duplicate restart');
	confirmStop({ prepared: true });
	await restarting;
	assert.equal(delayed.forkEnvironments.length, 2);

	for (const treeConfirmed of [true, false]) {
		const unsafe = await launchTray({}, undefined, async child => {
			child.emit('exit', 0);
			if (!treeConfirmed) throw new Error('Unconfirmed process-tree shutdown');
			return { prepared: false };
		});
		await unsafe.restart();
		await unsafe.restart();
		assert.equal(unsafe.forkEnvironments.length, 1, 'An uncertain stop remains blocked on subsequent clicks');
	}

	const unexpected = await launchTray({});
	unexpected.children[0].emit('exit', 1);
	await unexpected.restart();
	assert.equal(unexpected.forkEnvironments.length, 1, 'An unexpected root exit leaves tree shutdown unconfirmed');

	const quitting = await launchTray({}, undefined, child => {
		child.emit('exit', 0);
		return new Promise(resolve => { confirmStop = resolve; });
	});
	const restartingBeforeQuit = quitting.restart();
	await new Promise(setImmediate);
	quitting.quit();
	assert.equal(quitting.appQuits(), 0, 'Quit joins the stop already in progress');
	confirmStop({ prepared: true });
	await restartingBeforeQuit;
	assert.equal(quitting.forkEnvironments.length, 1);
	assert.equal(quitting.appQuits(), 1);
}

async function run() {
	const directory = fs.mkdtempSync(path.join(require('os').tmpdir(), 'relay-login-'));
	try {
		const login = { directory };
		const gpu = { AI_MODEL_RELAY_GL_VIDEO_BACKEND: 'wgl', AI_MODEL_RELAY_GL_VIDEO_SANDBOX_ENABLED: '1' };
		const initial = await launchTray({ ...gpu, PRIVATE_TOKEN: 'never-persist' }, undefined, undefined, login);
		initial.setLogin(true);
		assert.equal(login.enabled, true);
		const restored = await launchTray({}, undefined, undefined, login);
		await restored.restart();
		for (const env of restored.forkEnvironments) {
			assert.equal(env.AI_MODEL_RELAY_GL_VIDEO_BACKEND, 'wgl');
			assert.equal(env.PRIVATE_TOKEN, undefined);
		}
		const override = await launchTray({ AI_MODEL_RELAY_GL_VIDEO_BACKEND: 'egl' }, undefined, undefined, login);
		assert.equal(override.forkEnvironments[0].AI_MODEL_RELAY_GL_VIDEO_SANDBOX_ENABLED, undefined);
		restored.setLogin(false);
		assert.equal(login.enabled, false);
		const disabled = await launchTray({}, undefined, undefined, login);
		assert.equal(disabled.forkEnvironments[0].AI_MODEL_RELAY_GL_VIDEO_BACKEND, undefined);
		disabled.setLogin(true);
		const again = await launchTray({}, undefined, undefined, login);
		assert.equal(again.forkEnvironments[0].AI_MODEL_RELAY_GL_VIDEO_BACKEND, 'wgl');
		again.logOff();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(again.appQuits(), 1);
		let attempts = 0;
		const retry = await launchTray({}, undefined, async child => {
			if (++attempts === 1) throw new Error('shutdown delayed');
			child.emit('exit', 0);
			return { prepared: true };
		}, login);
		retry.logOff();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(retry.appQuits(), 0);
		retry.logOff();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(retry.appQuits(), 1);
	} finally {
		fs.rmSync(directory, { recursive: true, force: true });
	}
	await testWindowsRestart();
	for (const mode of ['1', 'd3d12', 'd3d12-surfaceless', 'd3d12-mesa25']) {
		const enabled = { [probeFlag]: mode };
		const tray = await launchTray(enabled);
		assert.strictEqual(tray.forkEnvironments[0][probeFlag], mode);
		assert.strictEqual(Object.hasOwn(enabled, probeFlag), false);
		await tray.restart();
		await tray.restart();
		assert.deepStrictEqual(tray.forkEnvironments.map((env) => env[probeFlag]), [mode, undefined, undefined]);
	}
	const diagnosticSelector = 'qwen-diagnostics:qwen3-asr-0.6b';
	const asrLaunch = { [asrProbeFlag]: diagnosticSelector };
	const diagnosticTray = await launchTray(asrLaunch);
	assert.strictEqual(Object.hasOwn(asrLaunch, asrProbeFlag), false);
	await diagnosticTray.restart();
	assert.deepStrictEqual(diagnosticTray.forkEnvironments.map((env) => env[asrProbeFlag]), [diagnosticSelector, undefined]);

	for (const firstForkFailure of ['throw', 'error']) {
		const retry = { [probeFlag]: '1', [asrProbeFlag]: 'whisper-small', [imageProbeFlag]: '1', [mediaProbeFlag]: '1',
			AI_MODEL_RELAY_ASR_DOCKER: 'C:\\Docker\\docker.exe', AI_MODEL_RELAY_IMAGE_UPSCALE_DOCKER: 'C:\\Docker\\docker.exe' };
		const failedTray = await launchTray(retry, firstForkFailure);
		assert.strictEqual(retry[probeFlag], '1');
		assert.strictEqual(retry[asrProbeFlag], 'whisper-small');
		assert.strictEqual(retry[imageProbeFlag], '1');
		assert.strictEqual(retry[mediaProbeFlag], '1');
		await failedTray.restart();
		await failedTray.restart();
		assert.deepStrictEqual(failedTray.forkEnvironments.map((env) => env[probeFlag]), ['1', '1', undefined]);
		assert.deepStrictEqual(failedTray.forkEnvironments.map((env) => env[asrProbeFlag]), ['whisper-small', 'whisper-small', undefined]);
		assert.deepStrictEqual(failedTray.forkEnvironments.map((env) => env[imageProbeFlag]), ['1', '1', undefined]);
		assert.deepStrictEqual(failedTray.forkEnvironments.map((env) => env[mediaProbeFlag]), ['1', '1', undefined]);
		for (const env of failedTray.forkEnvironments) {
			assert.strictEqual(env.AI_MODEL_RELAY_ASR_DOCKER, retry.AI_MODEL_RELAY_ASR_DOCKER);
			assert.strictEqual(env.AI_MODEL_RELAY_IMAGE_UPSCALE_DOCKER, retry.AI_MODEL_RELAY_IMAGE_UPSCALE_DOCKER);
		}
	}

	for (const disabled of [{}, { [probeFlag]: '0' }]) {
		const coldTray = await launchTray({ ...disabled });
		await coldTray.restart();
		assert.deepStrictEqual(coldTray.forkEnvironments.map((env) => env[probeFlag]), [disabled[probeFlag], disabled[probeFlag]]);
	}
	console.log('main-operator-probe-once tests passed');
}

run().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});

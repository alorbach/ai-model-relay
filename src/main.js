'use strict';

const fs = require('fs');
const path = require('path');
const { fork } = require('child_process');
const { app, BaseWindow, clipboard, dialog, Menu, nativeImage, safeStorage, shell, Tray } = require('electron');
const { saveLoginGpuProfile, readLoginGpuProfile, selectSettings } = require('./login-gpu-profile');
const packageInfo = require('../package.json');
const codex = require('./codex');
const { PRODUCT_NAME, SHORT_NAME, LEGACY_PRODUCT_NAME } = require('./brand');
const { appendLog, safeError } = require('./diagnostics');
const { stopBridgeChild } = require('./bridge-shutdown');
const security = require('./security');
const securePairingCode = require('./secure-pairing-code');
const { buildTrayMenuTemplate, shortText, formatElapsed } = require('./tray-menu');

const { OPERATOR_REMOTION_GPU_PROBE_ENV, operatorRemotionProbeMode } = require('./remotion-probe-config');
const { consumeMediaOperatorProbeRequests } = require('./media-operator-probe-config');

let buildInfo = {};
try {
	buildInfo = require('./build-info.json');
} catch (error) {
	buildInfo = { version: packageInfo.version, build_number: 'dev', build_version: packageInfo.version };
}

let tray = null;
let sessionWindow = null;
let loginGpuProfile = {};

function setLaunchOnLogin(checked) {
	if (checked && process.platform === 'win32') {
		const directory = app.getPath('userData');
		const explicit = selectSettings(process.env);
		// Replace a supplied profile as a unit. Never inherit a private-root
		// confirmation or a verified-image flag for a different configuration.
		const profile = Object.keys(explicit).length ? explicit : readLoginGpuProfile(directory);
		saveLoginGpuProfile(directory, profile);
		loginGpuProfile = profile;
	}
	app.setLoginItemSettings({ openAtLogin: checked });
}
let serverProcess = null;
let serverPort = Number(process.env.ALORBACH_CODEX_BRIDGE_PORT || 8765);
let currentPairingCode = '';
let currentPairingCodePersistent = false;
let configuredPersistentPairingCode = '';
let pairingCodePersistenceAvailable = false;
let bridgeState = 'Starting';
let lastServerError = '';
let cachedCodexStatus = { success: false, message: 'Checking Codex status...', details: {} };
let jobState = { running_count: 0, queued_count: 0, max_concurrent: 2, active: [], queued: [], recent: [] };
let trayIconImage = null;
let currentTrayIconKey = '';

function loadTrayIcon() {
	const candidates = [
		// The relay favicon is the single product icon for the application, tray,
		// installer, and browser page.
		path.join(__dirname, '..', 'assets', 'favicon.ico'),
		path.join(__dirname, '..', 'assets', 'favicon.png'),
	];
	for (const iconPath of candidates) {
		const icon = nativeImage.createFromPath(iconPath);
		if (!icon.isEmpty()) {
			return icon.resize({ width: 16, height: 16 });
		}
	}
	return nativeImage.createFromDataURL('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAKElEQVR4AWMYNmzYf2RgYGBg+P//PwM1ARMDlcGogaMGjhowasCoAQB2pQMe98LPUQAAAABJRU5ErkJggg==');
}

function trayIcon() {
	if (!trayIconImage) {
		trayIconImage = loadTrayIcon();
	}
	return trayIconImage;
}

function bridgeUrl() {
	return `http://127.0.0.1:${serverPort}`;
}

function statusPageUrl() {
	return `${bridgeUrl()}/status`;
}

function displayVersion() {
	const build = buildInfo.build_number || 'dev';
	return `${buildInfo.version || packageInfo.version} (${build})`;
}

function openStatusPage() {
	if (bridgeState === 'Running') {
		shell.openExternal(statusPageUrl());
	}
}

function refreshCodexStatus() {
	setTimeout(() => {
		cachedCodexStatus = codex.checkStatus();
		refreshTray();
	}, 0);
}

function copyDiagnostics(status, pairedOrigins) {
	const pairings = security.getPairings();
	const safePairings = {};
	for (const origin of Object.keys(pairings)) {
		safePairings[origin] = {
			paired_at: pairings[origin].paired_at || '',
		};
	}
	clipboard.writeText(JSON.stringify({
		app: PRODUCT_NAME,
		short_name: SHORT_NAME,
		legacy_app: LEGACY_PRODUCT_NAME,
		version: buildInfo.version || packageInfo.version,
		build_number: buildInfo.build_number || 'dev',
		build_version: buildInfo.build_version || '',
		bridge_state: bridgeState,
		bridge_url: bridgeUrl(),
		last_server_error: lastServerError,
		codex_status: status,
		jobs: jobState,
		paired_origins: pairedOrigins,
		pairings: safePairings,
		state_path: security.statePath,
		log_path: appendLog('main', 'Diagnostics copied from tray.'),
	}, null, 2));
}

async function loadPersistentPairingCode() {
	pairingCodePersistenceAvailable = await securePairingCode.isSecureStorageAvailable(safeStorage, process.platform);
	const ciphertext = String(security.readState().persistent_pairing_code_ciphertext || '');
	if (!ciphertext || !pairingCodePersistenceAvailable) return '';
	try {
		const result = await securePairingCode.decryptPairingCode(ciphertext, safeStorage, process.platform);
		if (result.ciphertext && result.ciphertext !== ciphertext) {
			security.updateState((state) => {
				state.persistent_pairing_code_ciphertext = result.ciphertext;
				return state;
			});
		}
		return result.pairingCode;
	} catch (error) {
		appendLog('main', 'Saved fixed pairing code could not be loaded; Relay will use a rotating code.');
		return '';
	}
}

async function savePersistentPairingCode(code) {
	const normalized = String(code || '');
	let ciphertext = '';
	if (normalized) {
		ciphertext = await securePairingCode.encryptPairingCode(normalized, safeStorage, process.platform);
	}
	security.updateState((state) => {
		if (ciphertext) state.persistent_pairing_code_ciphertext = ciphertext;
		else delete state.persistent_pairing_code_ciphertext;
		return state;
	});
	configuredPersistentPairingCode = normalized;
}

function replyToServer(child, message) {
	try {
		if (child && child.connected) child.send(message);
	} catch (error) {
		appendLog('main', 'Relay pairing settings response could not be delivered.');
	}
}

async function handlePairingCodeSaveRequest(child, message) {
	const requestId = String(message.requestId || '');
	const code = String(message.pairingCode || '');
	try {
		if (code && !securePairingCode.isValidPairingCode(code)) {
			throw new Error('Pairing code must contain exactly six digits.');
		}
		if (code && !(await securePairingCode.isSecureStorageAvailable(safeStorage, process.platform))) {
			throw new Error('OS-backed secure storage is unavailable.');
		}
		await savePersistentPairingCode(code);
		replyToServer(child, { type: 'pairing-code-save-result', requestId, success: true });
	} catch (error) {
		appendLog('main', 'Fixed pairing code could not be saved securely.');
		replyToServer(child, {
			type: 'pairing-code-save-result',
			requestId,
			success: false,
			message: error && error.message === 'OS-backed secure storage is unavailable.'
				? 'OS-backed secure storage is unavailable.'
				: 'The pairing code could not be saved securely.',
		});
	}
}

let bridgeStopPromise = null;
let bridgeRestartBlocked = '';
let bridgeRestarting = false;
let quitInProgress = false;
let quitComplete = false;
function stopBridge() {
	if (bridgeStopPromise) return bridgeStopPromise;
	if (!serverProcess) {
		return Promise.resolve();
	}
	const child = serverProcess;
	bridgeStopPromise = Promise.resolve().then(() => stopBridgeChild(child)).then(({ prepared }) => {
		if (serverProcess === child) serverProcess = null;
		if (process.platform === 'win32' && !prepared) {
			bridgeRestartBlocked = 'The Bridge exited without confirming shutdown preparation.';
		}
	}).catch((error) => {
		if (process.platform === 'win32') bridgeRestartBlocked = 'The previous Bridge process tree could not be confirmed stopped.';
		throw error;
	}).finally(() => { bridgeStopPromise = null; });
	return bridgeStopPromise;
}

function startBridge() {
	return new Promise((resolve) => {
		let settled = false;
		function finish() {
			if (!settled) {
				settled = true;
				resolve();
			}
		}
		bridgeState = 'Starting';
		lastServerError = '';
		refreshTray();
		const serverScript = path.join(__dirname, 'server.js');
		let child;
		try {
			child = fork(serverScript, [`--port=${serverPort}`], {
				env: {
					...loginGpuProfile,
					...process.env,
					ELECTRON_RUN_AS_NODE: '1',
				},
				stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
			});
		} catch (error) {
			lastServerError = error && error.message ? error.message : String(error);
			bridgeState = 'Failed';
			appendLog('main', 'Bridge server fork failed.', { error: safeError(error) });
			refreshTray();
			finish();
			return;
		}
		// Consume the authorization once a child exists, before any tray restart.
		if (child.pid) {
			consumeMediaOperatorProbeRequests(process.env);
			if (operatorRemotionProbeMode(process.env[OPERATOR_REMOTION_GPU_PROBE_ENV])) {
				delete process.env[OPERATOR_REMOTION_GPU_PROBE_ENV];
			}
		}
		serverProcess = child;

		if (child.stdout) child.stdout.on('data', (chunk) => {
			const text = String(chunk || '').trim();
			if (text) {
				lastServerError = '';
				appendLog('main', 'Bridge server stdout.', { output: text.slice(-4000) });
			}
		});
		try {
			child.send({
				type: 'initialize-pairing-code',
				pairingCode: configuredPersistentPairingCode,
				pairingCodePersistenceAvailable,
			});
		} catch (error) {
			appendLog('main', 'Relay pairing-code initialization could not be sent.');
		}

		if (child.stderr) child.stderr.on('data', (chunk) => {
			const text = String(chunk || '').trim();
			if (text) {
				lastServerError = text;
				appendLog('main', 'Bridge server stderr.', { output: text.slice(-4000) });
			}
		});
		child.on('message', (message) => {
			if (!message || typeof message !== 'object') {
				return;
			}
			if (message.type === 'save-persistent-pairing-code') {
				void handlePairingCodeSaveRequest(child, message);
				return;
			}
			if (message.type === 'ready') {
				serverPort = Number(message.port || serverPort);
				currentPairingCode = String(message.pairingCode || currentPairingCode || '');
				currentPairingCodePersistent = message.persistentPairingCode === true;
				bridgeState = 'Running';
				refreshTray();
				finish();
			} else if (message.type === 'pairing-code') {
				currentPairingCode = String(message.pairingCode || currentPairingCode || '');
				currentPairingCodePersistent = message.persistent === true;
				configuredPersistentPairingCode = currentPairingCodePersistent ? currentPairingCode : '';
				refreshTray();
			} else if (message.type === 'error') {
				lastServerError = String(message.message || '');
				bridgeState = 'Failed';
				appendLog('main', 'Bridge server reported an error.', { message: lastServerError });
				refreshTray();
				finish();
			} else if (message.type === 'job-state') {
				jobState = {
					running_count: Number(message.jobs && message.jobs.running_count) || 0,
					queued_count: Number(message.jobs && message.jobs.queued_count) || 0,
					max_concurrent: Number(message.jobs && message.jobs.max_concurrent) || 1,
					active: Array.isArray(message.jobs && message.jobs.active) ? message.jobs.active : [],
					queued: Array.isArray(message.jobs && message.jobs.queued) ? message.jobs.queued : [],
					recent: Array.isArray(message.jobs && message.jobs.recent) ? message.jobs.recent : [],
				};
				refreshTray();
			}
		});
		child.once('error', (error) => {
			if (serverProcess === child && (!child.pid || process.platform !== 'win32')) {
				serverProcess = null;
			}
			lastServerError = error && error.message ? error.message : String(error);
			bridgeState = 'Failed';
			appendLog('main', 'Bridge server child process error.', { error: safeError(error) });
			refreshTray();
			finish();
		});
		child.once('exit', (code) => {
			if (serverProcess === child) {
				serverProcess = null;
				if (process.platform === 'win32' && !bridgeStopPromise) {
					bridgeRestartBlocked = 'The previous Bridge exited before its process-tree shutdown could be confirmed.';
				}
				bridgeState = code === 0 ? 'Stopped' : 'Stopped unexpectedly';
				if (code !== 0) {
					appendLog('main', 'Bridge server stopped unexpectedly.', { exit_code: code });
				}
				refreshTray();
			}
			finish();
		});
	});
}

async function restartBridge() {
	if (bridgeRestarting || quitInProgress) return;
	bridgeRestarting = true;
	try {
		if (bridgeRestartBlocked) throw new Error(bridgeRestartBlocked);
		bridgeState = 'Restarting';
		refreshTray();
		await stopBridge();
		if (bridgeRestartBlocked) throw new Error(bridgeRestartBlocked);
		if (!quitInProgress) await startBridge();
	} catch (error) {
		bridgeState = 'Restart blocked';
		lastServerError = bridgeRestartBlocked || error.message;
		appendLog('main', 'Bridge restart was blocked.', { error: safeError(error) });
		refreshTray();
	} finally {
		bridgeRestarting = false;
	}
}

function buildMenu() {
	const status = cachedCodexStatus;
	const pairedOrigins = Object.keys(security.getPairings());
	return Menu.buildFromTemplate(buildTrayMenuTemplate({
		displayVersion: displayVersion(),
		bridgeState,
		bridgeUrl: bridgeUrl(),
		codexStatus: status,
		jobState,
		pairingCode: currentPairingCode,
		pairingCodePersistent: currentPairingCodePersistent,
		pairedOrigins,
		launchOnLogin: app.getLoginItemSettings().openAtLogin,
	}, {
		copyText: (text) => clipboard.writeText(text),
		copyPairingCode: () => clipboard.writeText(currentPairingCode),
		copyBridgeUrl: () => clipboard.writeText(bridgeUrl()),
		copyDiagnostics: () => copyDiagnostics(status, pairedOrigins),
		refreshCodexStatus: () => refreshCodexStatus(),
		openStatusPage: () => openStatusPage(),
		openStatusJson: () => shell.openExternal(bridgeUrl() + '/v1/status'),
		openDataFolder: () => {
			fs.mkdirSync(security.stateDir, { recursive: true });
			shell.openPath(security.stateDir);
		},
		setLaunchOnLogin: (checked) => {
			try {
				setLaunchOnLogin(checked);
			} catch (error) {
				appendLog('main', 'Could not change login settings.', { error: safeError(error) });
				dialog.showErrorBox(PRODUCT_NAME, 'Could not change Launch on login. Check the Relay log.');
			}
			refreshTray();
		},
		openCodexLoginHelp: () => shell.openExternal('https://help.openai.com/'),
		unpairSite: (origin) => {
			security.removePairing(origin);
			try {
				if (serverProcess && serverProcess.connected) serverProcess.send({ type: 'unpair', origin });
			} catch (error) {
				appendLog('main', 'Bridge server could not be told about the unpaired site.', { error: safeError(error) });
			}
			refreshTray();
		},
		restartBridge: () => restartBridge(),
		quit: () => app.quit(),
	}));
}

function setTrayIcon() {
	if (!tray || currentTrayIconKey === 'favicon') {
		return;
	}
	tray.setImage(trayIcon());
	currentTrayIconKey = 'favicon';
}

function updateTrayIcon() {
	setTrayIcon();
}

function refreshTray() {
	if (!tray) {
		return;
	}
	const activeJobs = (jobState.active || []).slice(0, 3).map((job) => {
		const id = job.short_request_id || job.request_id || job.id || 'job';
		const model = job.model ? ` ${shortText(job.model, 24)}` : '';
		return `${id}: ${job.type}${model} ${formatElapsed(job.elapsed_ms)}`;
	});
	updateTrayIcon();
	const tooltip = [
		PRODUCT_NAME,
		`formerly ${LEGACY_PRODUCT_NAME}`,
		`Bridge: ${bridgeState}`,
		bridgeUrl(),
		`Codex: ${cachedCodexStatus.success ? 'Ready' : 'Needs attention'}`,
		`Running: ${jobState.running_count || 0} / Queued: ${jobState.queued_count || 0}`,
		...activeJobs,
		'Pairing code' + (currentPairingCodePersistent ? ' (fixed)' : '') + ': ' + (currentPairingCode || 'starting'),
	].join('\n');
	tray.setToolTip(tooltip);
	tray.setContextMenu(buildMenu());
}

async function boot() {
	try {
		if (process.platform === 'win32' && app.isPackaged && process.argv.includes('--enable-launch-on-login')) {
			// Setup only. No second tray or bridge while the operator registers this installation.
			try {
				setLaunchOnLogin(true);
				app.exit(app.getLoginItemSettings().openAtLogin ? 0 : 1);
			} catch {
				app.exit(1);
			}
			return;
		}
		tray = new Tray(trayIcon('idle'));
		if (process.platform === 'win32') {
			// A tray alone receives no session-end events. Start the regular
			// bridge shutdown early without blocking or vetoing Windows logoff.
			sessionWindow = new BaseWindow({ show: false, skipTaskbar: true });
			sessionWindow.on('query-session-end', () => app.quit());
		}
		if (process.platform === 'win32' && app.getLoginItemSettings().openAtLogin &&
			!Object.keys(selectSettings(process.env)).length) {
			try {
				loginGpuProfile = readLoginGpuProfile(app.getPath('userData'));
			} catch (error) {
				appendLog('main', 'Could not load the GPU login profile.', { error: safeError(error) });
			}
		}
		configuredPersistentPairingCode = await loadPersistentPairingCode();
		tray.on('double-click', () => openStatusPage());
		refreshTray();
		await startBridge();
		refreshCodexStatus();
		setInterval(refreshCodexStatus, 60000).unref();
		setInterval(refreshTray, 15000).unref();
	} catch (error) {
		lastServerError = error && error.message ? error.message : String(error);
		bridgeState = 'Failed';
		appendLog('main', 'Bridge tray boot failed.', { error: safeError(error) });
		refreshTray();
	}
}

app.whenReady().then(boot).catch((error) => {
	lastServerError = error && error.message ? error.message : String(error);
	bridgeState = 'Failed';
	appendLog('main', 'Electron app readiness failed.', { error: safeError(error) });
	refreshTray();
});

process.on('uncaughtException', (error) => {
	appendLog('main', 'Uncaught exception in tray process.', { error: safeError(error) });
	lastServerError = error && error.message ? error.message : String(error);
	bridgeState = 'Failed';
	refreshTray();
});

process.on('unhandledRejection', (reason) => {
	appendLog('main', 'Unhandled rejection in tray process.', { error: safeError(reason) });
	lastServerError = reason && reason.message ? reason.message : String(reason);
	bridgeState = 'Failed';
	refreshTray();
});

app.on('before-quit', (event) => {
	if (quitComplete || (!serverProcess && !bridgeStopPromise)) return;
	event.preventDefault();
	if (quitInProgress) return;
	quitInProgress = true;
	stopBridge().then(() => { quitComplete = true; app.quit(); }).catch((error) => {
		quitInProgress = false;
		lastServerError = 'Bridge shutdown failed; the desktop remains open.';
		appendLog('main', 'Bridge shutdown could not be confirmed during quit.', { error: safeError(error) });
		refreshTray();
	});
});

app.on('window-all-closed', (event) => {
	event.preventDefault();
});

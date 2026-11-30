'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { build } = require('../package.json');
const successMessage = 'Packaged relay started from app.asar, served /status, and shut down.';

async function checkPackagedServer(archivePath) {
	assert.ok(process.versions.electron, 'The smoke test must run in packaged Electron.');
	const { startServer } = require(path.join(archivePath, 'src', 'server.js'));
	const { port, server } = await startServer({ backgroundRefresh: false, operatorRemotionGpuProbe: false });
	try {
		assert.ok(port > 0);
		const response = await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(5000) });
		assert.equal(response.status, 200);
		await response.arrayBuffer();
	} finally {
		await server.prepareShutdown();
	}
}

function runInPackagedElectron() {
	const packageDir = path.resolve(process.argv[2] || path.join(__dirname, '..', build.directories.output, 'win-unpacked'));
	const executable = path.join(packageDir, `${build.productName}.exe`);
	const archive = path.join(packageDir, 'resources', 'app.asar');
	fs.accessSync(executable);
	fs.accessSync(archive);

	const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-packaged-test-'));
	try {
		// Seed the state file so startup never migrates the legacy relay's state.
		fs.writeFileSync(path.join(isolatedDir, 'state.json'), '{}');
		const child = spawnSync(executable, [__filename, '--inside-electron', archive], {
			cwd: isolatedDir,
			env: {
				SystemRoot: process.env.SystemRoot,
				USERPROFILE: isolatedDir,
				APPDATA: isolatedDir,
				LOCALAPPDATA: isolatedDir,
				TEMP: isolatedDir,
				TMP: isolatedDir,
				ELECTRON_RUN_AS_NODE: '1',
				AI_MODEL_RELAY_STATE_DIR: isolatedDir,
				ALORBACH_CODEX_BRIDGE_PORT: '0',
			},
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
			timeout: 15000,
			windowsHide: true,
		});
		if (child.error) throw child.error;
		assert.equal(child.status, 0, child.stderr || 'Packaged relay smoke test failed.');
		assert.ok(child.stdout.split(/\r?\n/).includes(successMessage), 'Packaged Electron did not complete the server smoke test.');
		console.log(successMessage);
	} finally {
		fs.rmSync(isolatedDir, { recursive: true, force: true });
	}
}

if (process.argv[2] === '--inside-electron') {
	checkPackagedServer(process.argv[3]).then(() => console.log(successMessage)).catch(error => {
		console.error(error.stack);
		process.exitCode = 1;
	});
} else {
	runInPackagedElectron();
}

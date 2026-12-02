'use strict';

const path = require('path');
const { spawn, spawnSync } = require('child_process');

const TORCH_PROBE = 'import json,torch; info={"available":bool(torch.cuda.is_available()),"version":getattr(torch,"__version__",""),"cuda_version":getattr(getattr(torch,"version",None),"cuda",None),"device_count":int(torch.cuda.device_count()) if hasattr(torch,"cuda") else 0}; print(json.dumps(info)); raise SystemExit(0 if info["available"] else 1)';
const CUDA_TORCH_CONSTRAINT_FILENAME = 'cuda-torch-constraint.txt';
const DEFAULT_TORCH_INDEX = process.env.AI_MODEL_RELAY_UPSCALE_TORCH_INDEX_URL || process.env.ALORBACH_QWEN_TORCH_INDEX_URL || 'https://download.pytorch.org/whl/cu128';
const WINDOWS_TREE_STOP_TIMEOUT_MS = 10000;

function parseTorchProbe(result) {
	let probe = {};
	try { probe = JSON.parse(String(result && result.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '{}'); } catch (error) { probe = {}; }
	const version = String(probe.version || '').toLowerCase();
	const cpuWheel = version.includes('+cpu') || (!probe.cuda_version && version && !probe.available);
	const ok = !cpuWheel && !!(result && !result.error && result.status === 0 && probe.available);
	return { probe, version, cpuWheel, ok };
}

function torchConstraintText(freezeStdout, probeVersion) {
	const pinned = String(freezeStdout || '')
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => /^(torch|torchvision|torchaudio)==/i.test(line));
	if (pinned.length) return `${pinned.join('\n')}\n`;
	const version = String(probeVersion || '').trim();
	return version ? `torch==${version}\n` : '';
}

function constraintPath(venvPath) {
	return path.join(venvPath, CUDA_TORCH_CONSTRAINT_FILENAME);
}

async function evaluateCudaTorch(run, venvPython, emit, options = {}) {
	const indexUrl = options.indexUrl || DEFAULT_TORCH_INDEX;
	const cuda = await run(venvPython, ['-c', TORCH_PROBE], { timeout: Number(options.probeTimeout || 60000), onOutput: emit });
	const parsed = parseTorchProbe(cuda);
	const extras = {
		python: venvPython,
		python_version: options.pythonVersion || '',
		index_url: indexUrl,
		torch: parsed.probe,
	};
	if (parsed.cpuWheel) {
		return {
			success: false,
			code: options.cpuTorchCode || 'cuda_torch_cpu_wheel',
			message: options.cpuTorchMessage || `pip installed a CPU PyTorch wheel (${parsed.probe.version || parsed.version}) instead of a CUDA build from ${indexUrl}.`,
			result: cuda,
			extras,
		};
	}
	if (!parsed.ok) {
		return {
			success: false,
			code: options.cudaUnavailableCode || 'cuda_torch_unavailable',
			message: options.cudaUnavailableMessage || `CUDA PyTorch ${parsed.probe.version || ''} is installed but torch.cuda is not usable (CUDA ${parsed.probe.cuda_version || 'missing'}).`,
			result: cuda,
			extras,
		};
	}
	return { success: true, torch: parsed.probe };
}

function probeTorchStatus(python) {
	if (!python) return { ok: false, state: 'python_missing', version: '', probe: {} };
	try {
		const fs = require('fs');
		if (!fs.existsSync(python)) return { ok: false, state: 'python_missing', version: '', probe: {} };
		const result = spawnSync(python, ['-c', TORCH_PROBE], { encoding: 'utf8', shell: false, windowsHide: true, timeout: 15000 });
		const parsed = parseTorchProbe(result);
		if (parsed.cpuWheel) return { ok: false, state: 'cpu_torch', version: parsed.version, probe: parsed.probe };
		if (!parsed.ok) return { ok: false, state: 'cuda_unavailable', version: parsed.version, probe: parsed.probe };
		return { ok: true, state: 'cuda', version: parsed.version, probe: parsed.probe };
	} catch (error) {
		return { ok: false, state: 'torch_probe_failed', version: '', probe: {} };
	}
}

function killPidTree(pid, { platform = process.platform, timeoutMs = WINDOWS_TREE_STOP_TIMEOUT_MS, spawnTaskkill = spawn } = {}) {
	const numericPid = Number(pid);
	if (!Number.isInteger(numericPid) || numericPid <= 0) return false;
	if (platform === 'win32') {
		return new Promise((resolve) => {
			let taskkill;
			try {
				const executable = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
				taskkill = spawnTaskkill(executable, ['/pid', String(numericPid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
			} catch {
				resolve(false);
				return;
			}
			const finish = (confirmed) => { clearTimeout(timer); resolve(confirmed); };
			const timer = setTimeout(() => {
				finish(false);
				// Stop only this taskkill invocation when its deadline expires.
				try { taskkill.kill('SIGKILL'); } catch {}
			}, timeoutMs);
			taskkill.once('error', () => finish(false));
			taskkill.once('exit', (code) => finish(code === 0));
		});
	}
	try {
		const listed = spawnSync('pgrep', ['-P', String(numericPid)], { encoding: 'utf8', windowsHide: true, timeout: 2000 });
		const children = String(listed && listed.stdout || '')
			.trim()
			.split(/\s+/)
			.map((value) => Number(value))
			.filter((value) => Number.isInteger(value) && value > 0);
		for (const childPid of children) killPidTree(childPid, { platform });
	} catch (error) {}
	try {
		process.kill(numericPid, 'SIGKILL');
	} catch (error) {}
}

function processExited(child) {
	return child.exitCode != null || Boolean(child.signalCode);
}

function killProcessTree(child, { platform = process.platform, timeoutMs = WINDOWS_TREE_STOP_TIMEOUT_MS, spawnTaskkill = spawn } = {}) {
	if (!child) return;
	if (platform === 'win32' && child.pid) {
		// Once the root has exited, taskkill can no longer establish which
		// descendants belong to it. Never apply a later kill to that PID.
		if (processExited(child)) return Promise.resolve(false);
		return new Promise((resolve) => {
			let rootExited = false;
			let treeKilled = false;
			const finish = confirmed => {
				clearTimeout(timer);
				child.off('exit', onExit);
				resolve(confirmed);
			};
			const onExit = () => {
				rootExited = true;
				if (treeKilled) finish(true);
			};
			const timer = setTimeout(() => finish(false), timeoutMs);
			child.once('exit', onExit);
			killPidTree(child.pid, { platform, timeoutMs, spawnTaskkill }).then(confirmed => {
				treeKilled = confirmed;
				if (!confirmed || rootExited) finish(confirmed);
			});
		});
	}
	if (child.pid) killPidTree(child.pid, { platform });
	else if (typeof child.kill === 'function') {
		try { child.kill('SIGKILL'); } catch (error) {}
	}
}

function waitForProcessResult(child, { signal, timeoutMs, platform = process.platform, killTree = killProcessTree } = {}) {
	return new Promise(resolve => {
		let timer;
		let stopReason;
		let spawnError;
		const finish = result => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			child.off('error', onError);
			child.off('close', onClose);
			resolve({ ...result, stopReason, error: spawnError });
		};
		const onClose = (status, signal) => {
			// A root close can precede taskkill's traversal and final status.
			if (stopReason && platform === 'win32' && child.pid) return;
			finish({ status, signal });
		};
		const onError = error => { spawnError = error; };
		const requestStop = async (reason) => {
			if (stopReason) return;
			stopReason = reason;
			clearTimeout(timer);
			if (platform !== 'win32') {
				killTree(child);
				return;
			}
			if (!child.pid) return; // A spawn failure still produces close.
			let confirmed = false;
			try { confirmed = await killTree(child, { platform }); } catch {}
			finish({ status: null, signal: child.signalCode, termination_confirmed: confirmed === true });
		};
		const onAbort = () => requestStop('cancelled');
		child.on('error', onError);
		child.once('close', onClose);
		if (timeoutMs) {
			timer = setTimeout(() => requestStop('timeout'), timeoutMs);
		}
		if (signal?.aborted) onAbort();
		else signal?.addEventListener('abort', onAbort, { once: true });
	});
}

function attachProcessAbort(child, signal, onAbort) {
	if (!child) return () => {};
	const abort = () => {
		if (typeof onAbort === 'function') onAbort();
		killProcessTree(child);
	};
	if (!signal || typeof signal.addEventListener !== 'function') return () => {};
	if (signal.aborted) {
		abort();
		return () => {};
	}
	signal.addEventListener('abort', abort, { once: true });
	return () => {
		if (typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', abort);
	};
}

module.exports = {
	TORCH_PROBE,
	CUDA_TORCH_CONSTRAINT_FILENAME,
	DEFAULT_TORCH_INDEX,
	attachProcessAbort,
	constraintPath,
	evaluateCudaTorch,
	killPidTree,
	killProcessTree,
	parseTorchProbe,
	probeTorchStatus,
	torchConstraintText,
	waitForProcessResult,
};

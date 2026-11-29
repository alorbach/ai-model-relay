'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const asr = require('./asr');

const PYTHON_MODULE_PROBE = [
	'import importlib.util, importlib.metadata, json',
	'def inspect(module, distribution):',
	' try:',
	'  present = importlib.util.find_spec(module) is not None',
	'  version = importlib.metadata.version(distribution) if present else ""',
	'  return {"present": present, "version": version}',
	' except Exception: return {"present": False, "version": ""}',
	'print(json.dumps({"whisperx": inspect("whisperx", "whisperx"), "faster_whisper": inspect("faster_whisper", "faster-whisper")}))',
].join('\n');

function boundedProbe(command, args, options = {}) {
	return new Promise((resolve) => {
		if (!command) { resolve({ state: 'not_configured', stdout: '' }); return; }
		let child;
		try { child = (options.spawn || spawn)(command, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); }
		catch (error) { resolve({ state: 'probe_failed', stdout: '' }); return; }
		let stdout = '';
		let settled = false;
		const finish = (state) => { if (settled) return; settled = true; clearTimeout(timer); resolve({ state, stdout: state === 'detected' ? stdout : '' }); };
		const stop = (state) => { try { child.kill('SIGKILL'); } catch (error) {} finish(state); };
		const timer = setTimeout(() => stop('probe_timeout'), options.timeoutMs || 2000);
		child.stdout.on('data', (chunk) => {
			if (settled) return;
			if (Buffer.byteLength(stdout) + chunk.length > 64 * 1024) { stop('probe_output_limit'); return; }
			stdout += chunk.toString();
		});
		child.once('error', () => finish('probe_failed'));
		child.once('close', (code) => finish(code === 0 ? 'detected' : 'probe_failed'));
	});
}

function executable(value, names, env, platform = process.platform) {
	const valid = (candidate) => {
		try { return path.isAbsolute(candidate) && (!['win32'].includes(platform) || path.extname(candidate).toLowerCase() === '.exe') && fs.statSync(candidate).isFile(); }
		catch (error) { return false; }
	};
	// An explicit but invalid operator path never silently selects another tool.
	if (value) return valid(value) ? { command: value, source: 'operator' } : { command: '', source: 'invalid_operator_path' };
	for (const directory of String(env.PATH || env.Path || '').split(path.delimiter)) {
		if (!path.isAbsolute(directory)) continue;
		for (const name of names) { const candidate = path.join(directory, name); if (valid(candidate)) return { command: candidate, source: 'path' }; }
	}
	return { command: '', source: 'not_configured' };
}

function safeVersion(value) { return /^[a-zA-Z0-9.+_-]{1,80}$/.test(String(value || '')) ? String(value) : ''; }

function remotionPackage(root) {
	if (!root || !path.isAbsolute(root)) return { configured_project: false, renderer_package_present: false, version: '' };
	try {
		const file = path.join(root, 'node_modules', '@remotion', 'renderer', 'package.json');
		if (fs.statSync(file).size > 128 * 1024) throw new Error('Package manifest too large.');
		const metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
		return { configured_project: true, renderer_package_present: metadata.name === '@remotion/renderer', version: metadata.name === '@remotion/renderer' ? safeVersion(metadata.version) : '' };
	} catch (error) { return { configured_project: true, renderer_package_present: false, version: '' }; }
}

function upscaleSnapshot(capabilities) {
	const backend = (Array.isArray(capabilities && capabilities.backends) ? capabilities.backends : []).find((entry) => entry.id === 'local-upscale');
	return {
		source: 'existing_cached_driver', checked_at: capabilities && capabilities.last_checked || null,
		cached_ready: backend && typeof backend.ready === 'boolean' ? backend.ready : null,
		job_validated: false,
		models: (Array.isArray(backend && backend.models) ? backend.models : []).slice(0, 32).map((model) => ({
			id: String(model && model.id || '').slice(0, 160),
			installed: typeof model.installed === 'boolean' ? model.installed : null,
			manifest_valid: typeof model.manifest_valid === 'boolean' ? model.manifest_valid : null,
			checkout_valid: typeof model.checkout_valid === 'boolean' ? model.checkout_valid : null,
		})),
	};
}

function createRenderCapabilities(options = {}) {
	const env = options.env || process.env;
	const platform = options.platform || process.platform;
	const probe = options.probe || ((command, args) => boundedProbe(command, args));
	const asrRuntime = options.asr || asr;
	const now = options.now || Date.now;
	let cached = null;
	let cachedAt = 0;
	let pending = null;
	async function inspect() {
		const blender = executable(options.blenderPath || env.AI_MODEL_RELAY_BLENDER_PATH || '', [], env, platform);
		const node = executable(options.nodePath || env.AI_MODEL_RELAY_NODE_PATH || '', [platform === 'win32' ? 'node.exe' : 'node'], env, platform);
		const ffmpeg = executable(options.ffmpegPath || env.AI_MODEL_RELAY_FFMPEG_PATH || '', [platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'], env, platform);
		const smi = executable(options.nvidiaSmiPath || env.AI_MODEL_RELAY_NVIDIA_SMI || '', [platform === 'win32' ? 'nvidia-smi.exe' : 'nvidia-smi'], env, platform);
		let python = '';
		try { python = asrRuntime.venvPythonPath(asrRuntime.settings()); } catch (error) {}
		const pythonTool = executable(python, [], env, platform);
		const [blenderProbe, nodeProbe, ffmpegProbe, encodersProbe, gpuProbe, asrProbe] = await Promise.all([
			probe(blender.command, ['--background', '--factory-startup', '--version']),
			probe(node.command, ['--version']),
			probe(ffmpeg.command, ['-hide_banner', '-version']),
			probe(ffmpeg.command, ['-hide_banner', '-encoders']),
			probe(smi.command, ['--query-gpu=index,name,memory.total,memory.free,driver_version', '--format=csv,noheader,nounits']),
			probe(pythonTool.command, ['-I', '-c', PYTHON_MODULE_PROBE]),
		]);
		let modules = {};
		try { modules = JSON.parse(asrProbe.stdout); } catch (error) {}
		const moduleInfo = (name) => ({ present: !!(modules[name] && modules[name].present === true), version: safeVersion(modules[name] && modules[name].version), import_validated: false, cuda_validated: false, model_validated: false });
		const devices = gpuProbe.state !== 'detected' ? [] : gpuProbe.stdout.trim().split(/\r?\n/).slice(0, 16).flatMap((line) => {
			const [index, name, total, free, driver] = line.split(',').map((part) => part.trim());
			if (!/^\d+$/.test(index) || !Number.isFinite(Number(total)) || !Number.isFinite(Number(free)) || Number(total) <= 0 || Number(free) < 0) return [];
			return [{ index: Number(index), name: String(name || '').replace(/[^a-zA-Z0-9 .()_+-]/g, '').slice(0, 120), total_mb: Number(total), free_mb: Number(free), driver_version: safeVersion(driver) }];
		});
		let previous = {};
		try { previous = options.cachedCapabilities ? options.cachedCapabilities() : {}; } catch (error) {}
		const listed = ['h264_nvenc', 'hevc_nvenc'].filter((name) => encodersProbe.state === 'detected' && new RegExp(`\\b${name}\\b`).test(encodersProbe.stdout));
		return {
			success: true, checked_at: new Date(now()).toISOString(), cache_ttl_ms: 15000,
			evidence: 'host_detection_only', sandbox: { available: false, validated: false },
			blender: { source: blender.source, state: blenderProbe.state, detected: blenderProbe.state === 'detected', version: safeVersion((blenderProbe.stdout.match(/Blender\s+([\w.+-]+)/) || [])[1]), execution_ready: false },
			node: { source: node.source, state: nodeProbe.state, detected: nodeProbe.state === 'detected', version: safeVersion(nodeProbe.stdout.trim()) },
			remotion: { ...remotionPackage(options.remotionRoot || env.AI_MODEL_RELAY_REMOTION_ROOT || ''), execution_ready: false, sandbox_available: false },
			ffmpeg: { source: ffmpeg.source, state: ffmpegProbe.state, detected: ffmpegProbe.state === 'detected', version: safeVersion((ffmpegProbe.stdout.match(/ffmpeg version\s+([\w.+-]+)/) || [])[1]), encode_path_configured: !!(options.ffmpegPath || env.AI_MODEL_RELAY_FFMPEG_PATH), nvenc: { listed_encoders: listed, listing_state: encodersProbe.state, encode_validated: false } },
			asr: { environment: 'configured_relay_asr_venv', python_detected: asrProbe.state === 'detected', state: asrProbe.state, whisperx: moduleInfo('whisperx'), faster_whisper: moduleInfo('faster_whisper') },
			upscale: upscaleSnapshot(previous),
			gpu: { state: gpuProbe.state, available: devices.length > 0, devices, memory_is_snapshot: true, cuda_execution_validated: false },
		};
	}
	return {
		async snapshot() {
			if (cached && now() - cachedAt < 15000) return cached;
			if (pending) return pending;
			pending = inspect().then((value) => { cached = value; cachedAt = now(); return value; }).finally(() => { pending = null; });
			return pending;
		},
	};
}

module.exports = { createRenderCapabilities, boundedProbe, upscaleSnapshot };

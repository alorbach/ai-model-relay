'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { appendLog, createBoundedCollector, safeError } = require('./diagnostics');
const {
	constraintPath,
	DEFAULT_TORCH_INDEX,
	attachProcessAbort,
	evaluateCudaTorch,
	killProcessTree,
	parseTorchProbe,
	torchConstraintText,
	TORCH_PROBE,
} = require('./cuda-torch-venv');
const security = require('./security');
const { beginLocalModelDebugLog } = require('./temp-debug-logs');
const legacySandbox = require('./asr-legacy-sandbox').createLegacyAsrSandbox();

const MODEL_PREFIX = 'local-asr';
const LEGACY_AUDIO_MODEL_PREFIX = 'codex-local:audio';
const RUNNER_PATH = runnerPath('asr-runner.py');
const QWEN_RUNNER_PATH = runnerPath('asr-qwen-runner.py');
const DEFAULT_TIMEOUT_MS = Number(process.env.ALORBACH_ASR_TRANSCRIBE_TIMEOUT_MS || 1800000);
const SETUP_TIMEOUT_MS = Number(process.env.ALORBACH_ASR_SETUP_TIMEOUT_MS || 1800000);
const DEFAULT_PROBE_TTL_MS = Number(process.env.ALORBACH_ASR_PROBE_TTL_MS || 30000);
const DEFAULT_PYTHON310 = path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python310', 'python.exe');
const DEFAULT_PYTHON312 = path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python312', 'python.exe');
const DEFAULT_VENV_PATH = path.join(security.stateDir, 'asr-venv');
const DEFAULT_QWEN_VENV_PATH = path.join(security.stateDir, 'qwen-asr-venv');
const DEFAULT_QWEN_TORCH_INDEX_URL = process.env.ALORBACH_QWEN_TORCH_INDEX_URL || DEFAULT_TORCH_INDEX;
const JOB_RUNTIME_MESSAGE = 'Open Local ASR on the status page and use Install model to set up the runtime. Transcription jobs never pip-install packages; they download models only when Allow ASR model downloads is enabled.';
const MAX_AUDIO_BASE64_LENGTH = 67108864;
let probeCache = null;

const DEFAULT_MODELS = [
	{
		id: 'whisper-large-v3',
		label: 'Local Whisper Large v3',
		provider: 'faster-whisper',
		repo_id: 'ctranslate2-4you/whisper-large-v3-ct2-float32',
		gpu_repo_id: 'ctranslate2-4you/whisper-large-v3-ct2-float16',
		min_vram_mb: 8192,
		enabled: true,
		preferred_device: 'auto',
	},
	{
		id: 'whisper-medium',
		label: 'Local Whisper Medium',
		provider: 'faster-whisper',
		repo_id: 'Systran/faster-whisper-medium',
		min_vram_mb: 4096,
		enabled: true,
		preferred_device: 'auto',
	},
	{
		id: 'whisper-small',
		label: 'Local Whisper Small',
		provider: 'faster-whisper',
		repo_id: 'Systran/faster-whisper-small',
		min_vram_mb: 2048,
		enabled: true,
		preferred_device: 'auto',
	},
	{
		id: 'qwen3-asr-1.7b',
		label: 'Local Qwen3 ASR 1.7B',
		provider: 'qwen-asr',
		repo_id: 'Qwen/Qwen3-ASR-1.7B',
		aligner_repo_id: 'Qwen/Qwen3-ForcedAligner-0.6B',
		min_vram_mb: 10000,
		enabled: true,
		preferred_device: 'cuda',
	},
	{
		id: 'qwen3-asr-0.6b',
		label: 'Local Qwen3 ASR 0.6B',
		provider: 'qwen-asr',
		repo_id: 'Qwen/Qwen3-ASR-0.6B',
		aligner_repo_id: 'Qwen/Qwen3-ForcedAligner-0.6B',
		min_vram_mb: 6000,
		enabled: true,
		preferred_device: 'cuda',
	},
];

function unpackedAsarPath(sourcePath) {
	const normalized = String(sourcePath || '');
	const marker = `${path.sep}app.asar${path.sep}`;
	const index = normalized.indexOf(marker);
	if (index === -1) {
		return normalized;
	}
	return `${normalized.slice(0, index)}${path.sep}app.asar.unpacked${path.sep}${normalized.slice(index + marker.length)}`;
}

function runnerPath(filename, baseDir = __dirname) {
	return unpackedAsarPath(path.join(baseDir, filename));
}

function readState() {
	return security.readState();
}

function writeState(state) {
	security.writeState(state);
}

function fullModelId(id) {
	const model = String(id || '').trim();
	if (!model || model === MODEL_PREFIX) {
		return MODEL_PREFIX;
	}
	if (model.indexOf(`${MODEL_PREFIX}:`) === 0) {
		return model;
	}
	return `${MODEL_PREFIX}:${model}`;
}

function modelSlug(id) {
	const model = String(id || '').trim();
	if (!model || model === MODEL_PREFIX || model === `${MODEL_PREFIX}:auto` || model === LEGACY_AUDIO_MODEL_PREFIX) {
		return '';
	}
	if (model.indexOf(`${MODEL_PREFIX}:`) === 0) {
		return model.slice(MODEL_PREFIX.length + 1);
	}
	if (model.indexOf(`${LEGACY_AUDIO_MODEL_PREFIX}:`) === 0) {
		return model.slice(LEGACY_AUDIO_MODEL_PREFIX.length + 1);
	}
	return model;
}

function normalizeModelEntry(entry, fallback = {}) {
	const source = entry && typeof entry === 'object' ? entry : {};
	const id = modelSlug(source.id || fallback.id);
	const provider = ['faster-whisper', 'qwen-asr', 'qwen-aligner'].includes(String(source.provider || fallback.provider || 'faster-whisper'))
		? String(source.provider || fallback.provider || 'faster-whisper')
		: 'faster-whisper';
	return {
		id,
		label: String(source.label || fallback.label || id).trim() || id,
		provider,
		repo_id: String(source.repo_id || fallback.repo_id || '').trim(),
		gpu_repo_id: String(source.gpu_repo_id || fallback.gpu_repo_id || '').trim(),
		aligner_repo_id: String(source.aligner_repo_id || fallback.aligner_repo_id || '').trim(),
		local_path: String(source.local_path || fallback.local_path || '').trim(),
		aligner_local_path: String(source.aligner_local_path || fallback.aligner_local_path || '').trim(),
		min_vram_mb: Math.max(0, Number(source.min_vram_mb ?? fallback.min_vram_mb ?? 0) || 0),
		enabled: source.enabled !== false,
		preferred_device: ['auto', 'cpu', 'cuda'].includes(String(source.preferred_device || fallback.preferred_device || 'auto')) ? String(source.preferred_device || fallback.preferred_device || 'auto') : 'auto',
	};
}

function defaultSettings() {
	return {
		allow_package_install: true,
		allow_model_downloads: false,
		allow_qwen_cpu_offload: process.env.ALORBACH_QWEN_ALLOW_CPU_OFFLOAD !== '0',
		default_model: modelSlug(process.env.ALORBACH_ASR_DEFAULT_MODEL || ''),
		python_path: process.env.ALORBACH_ASR_PYTHON || '',
		venv_path: process.env.ALORBACH_ASR_VENV || DEFAULT_VENV_PATH,
		qwen_python_path: process.env.ALORBACH_QWEN_ASR_PYTHON || '',
		qwen_venv_path: process.env.ALORBACH_QWEN_ASR_VENV || DEFAULT_QWEN_VENV_PATH,
		qwen_chunk_seconds: Math.max(5, Number(process.env.ALORBACH_QWEN_CHUNK_SECONDS || 30) || 30),
		qwen_max_word_duration_seconds: Math.max(1, Number(process.env.ALORBACH_QWEN_MAX_WORD_DURATION_SECONDS || 12) || 12),
		cpu_threads: Math.max(1, Number(process.env.ALORBACH_ASR_CPU_THREADS || 4) || 4),
		num_workers: 1,
		beam_size: 5,
		best_of: 5,
		vad_filter: false,
		condition_on_previous_text: true,
		transcribe_timeout_ms: Math.max(1000, Number(process.env.ALORBACH_ASR_TRANSCRIBE_TIMEOUT_MS || 1800000) || 1800000),
		cuda_paths: process.env.ALORBACH_ASR_CUDA_PATHS || '',
		qwen_torch_index_url: process.env.ALORBACH_QWEN_TORCH_INDEX_URL || DEFAULT_TORCH_INDEX,
		models: DEFAULT_MODELS.map((entry) => normalizeModelEntry(entry)),
	};
}

function normalizeSettings(raw) {
	const defaults = defaultSettings();
	const source = raw && typeof raw === 'object' ? raw : {};
	const defaultById = new Map(defaults.models.map((entry) => [entry.id, entry]));
	const merged = {
		allow_package_install: source.allow_package_install !== false,
		allow_model_downloads: source.allow_model_downloads === true,
		allow_qwen_cpu_offload: source.allow_qwen_cpu_offload !== false,
		default_model: modelSlug(source.default_model || defaults.default_model || ''),
		python_path: String(source.python_path || defaults.python_path || '').trim(),
		venv_path: String(source.venv_path || defaults.venv_path || '').trim() || defaults.venv_path,
		qwen_python_path: String(source.qwen_python_path || defaults.qwen_python_path || '').trim(),
		qwen_venv_path: String(source.qwen_venv_path || defaults.qwen_venv_path || '').trim() || defaults.qwen_venv_path,
		qwen_chunk_seconds: Math.max(5, Number(source.qwen_chunk_seconds || defaults.qwen_chunk_seconds) || defaults.qwen_chunk_seconds),
		qwen_max_word_duration_seconds: Math.max(1, Number(source.qwen_max_word_duration_seconds || defaults.qwen_max_word_duration_seconds) || defaults.qwen_max_word_duration_seconds),
		cpu_threads: Math.max(1, Number(source.cpu_threads || defaults.cpu_threads) || defaults.cpu_threads),
		num_workers: Math.max(1, Number(source.num_workers || defaults.num_workers) || defaults.num_workers),
		beam_size: Math.max(1, Number(source.beam_size || defaults.beam_size) || defaults.beam_size),
		best_of: Math.max(1, Number(source.best_of || defaults.best_of) || defaults.best_of),
		vad_filter: source.vad_filter === true,
		condition_on_previous_text: source.condition_on_previous_text !== false,
		transcribe_timeout_ms: Math.max(1000, Number(source.transcribe_timeout_ms || defaults.transcribe_timeout_ms) || defaults.transcribe_timeout_ms),
		cuda_paths: String(source.cuda_paths || defaults.cuda_paths || '').trim(),
		qwen_torch_index_url: String(source.qwen_torch_index_url || defaults.qwen_torch_index_url || '').trim() || defaults.qwen_torch_index_url,
		models: [],
	};
	const seen = new Set();
	for (const entry of Array.isArray(source.models) ? source.models : []) {
		const normalized = normalizeModelEntry(entry, defaultById.get(modelSlug(entry && entry.id)));
		if (normalized.id && !seen.has(normalized.id)) {
			merged.models.push(normalized);
			seen.add(normalized.id);
		}
	}
	for (const fallback of defaults.models) {
		if (!seen.has(fallback.id)) {
			merged.models.push(fallback);
		}
	}
	return merged;
}

function settings() {
	const state = readState();
	return normalizeSettings(state.asr || {});
}

function saveSettings(nextSettings) {
	const saved = security.updateState((state) => {
		state.asr = normalizeSettings(nextSettings);
		return state;
	});
	invalidateProbeCache();
	return saved.asr;
}

function transcribeTimeoutMs(config = settings()) {
	return Math.max(1000, Number(config.transcribe_timeout_ms || process.env.ALORBACH_ASR_TRANSCRIBE_TIMEOUT_MS || 1800000) || 1800000);
}

function qwenTorchIndexUrl(config = settings()) {
	return String(config.qwen_torch_index_url || process.env.ALORBACH_QWEN_TORCH_INDEX_URL || DEFAULT_TORCH_INDEX).trim() || DEFAULT_TORCH_INDEX;
}

function audioExtensionForFormat(format) {
	const normalized = String(format || '').toLowerCase().replace(/[^a-z0-9]/g, '');
	if (['mp3', 'wav', 'm4a', 'mp4', 'ogg', 'opus', 'flac', 'webm'].includes(normalized)) {
		return normalized === 'opus' ? 'ogg' : normalized;
	}
	return 'audio';
}

function referenceTextFromPayload(payload = {}) {
	return String(payload.reference_text || payload.referenceText || payload.transcript || payload.lyrics || '').trim();
}

function runSync(command, args = [], options = {}) {
	return spawnSync(command, args, {
		encoding: 'utf8',
		shell: false,
		windowsHide: true,
		...options,
	});
}

function executableWorks(command, argsPrefix = []) {
	if (!command) {
		return false;
	}
	const result = runSync(command, [...argsPrefix, '-c', 'import sys; print(sys.version)']);
	return !result.error && result.status === 0;
}

function pythonCandidates(config = settings()) {
	const candidates = [];
	if (config.python_path) {
		candidates.push({ command: config.python_path, argsPrefix: [], source: 'settings' });
	}
	if (process.env.ALORBACH_ASR_PYTHON && process.env.ALORBACH_ASR_PYTHON !== config.python_path) {
		candidates.push({ command: process.env.ALORBACH_ASR_PYTHON, argsPrefix: [], source: 'environment' });
	}
	candidates.push({ command: DEFAULT_PYTHON310, argsPrefix: [], source: 'python310' });
	candidates.push({ command: 'py.exe', argsPrefix: ['-3.10'], source: 'py -3.10' });
	candidates.push({ command: 'python.exe', argsPrefix: [], source: 'python' });
	return candidates;
}

function qwenPythonCandidates(config = settings()) {
	const candidates = [];
	if (config.qwen_python_path) {
		candidates.push({ command: config.qwen_python_path, argsPrefix: [], source: 'qwen settings' });
	}
	if (process.env.ALORBACH_QWEN_ASR_PYTHON && process.env.ALORBACH_QWEN_ASR_PYTHON !== config.qwen_python_path) {
		candidates.push({ command: process.env.ALORBACH_QWEN_ASR_PYTHON, argsPrefix: [], source: 'qwen environment' });
	}
	candidates.push({ command: DEFAULT_PYTHON312, argsPrefix: [], source: 'python312' });
	candidates.push({ command: 'py.exe', argsPrefix: ['-3.12'], source: 'py -3.12' });
	candidates.push({ command: 'python.exe', argsPrefix: [], source: 'python' });
	return candidates;
}

function discoverPythonFromCandidates(candidates) {
	for (const candidate of candidates) {
		if (candidate.command.indexOf(path.sep) !== -1 && !fs.existsSync(candidate.command)) {
			continue;
		}
		if (executableWorks(candidate.command, candidate.argsPrefix)) {
			const version = runSync(candidate.command, [...candidate.argsPrefix, '-c', 'import sys; print(sys.version.split()[0])']);
			return {
				...candidate,
				version: (version.stdout || '').trim(),
				available: true,
			};
		}
	}
	return { available: false, command: '', argsPrefix: [], source: '', version: '' };
}

function discoverPython(config = settings()) {
	return discoverPythonFromCandidates(pythonCandidates(config));
}

function discoverQwenPython(config = settings()) {
	return discoverPythonFromCandidates(qwenPythonCandidates(config));
}

function venvPythonPath(config = settings()) {
	return process.platform === 'win32'
		? path.join(config.venv_path, 'Scripts', 'python.exe')
		: path.join(config.venv_path, 'bin', 'python');
}

function qwenVenvPythonPath(config = settings()) {
	return process.platform === 'win32'
		? path.join(config.qwen_venv_path, 'Scripts', 'python.exe')
		: path.join(config.qwen_venv_path, 'bin', 'python');
}

function hasPythonModule(pythonPath, moduleName) {
	if (!pythonPath || !fs.existsSync(pythonPath)) {
		return false;
	}
	const result = runSync(pythonPath, ['-c', `import importlib.util as u; raise SystemExit(0 if u.find_spec("${moduleName}") else 1)`]);
	return !result.error && result.status === 0;
}

function torchCudaInfo(pythonPath) {
	if (!pythonPath || !fs.existsSync(pythonPath)) {
		return { available: false, reason: 'venv_missing', version: '', cuda_version: '', device_count: 0 };
	}
	const result = runSync(pythonPath, ['-c', TORCH_PROBE]);
	const parsed = parseTorchProbe(result);
	const probe = parsed.probe || {};
	const cudaVersion = probe.cuda_version ? String(probe.cuda_version) : '';
	const deviceCount = Number(probe.device_count || 0) || 0;
	let reason = '';
	if (result.error || result.status !== 0) {
		reason = probe.error || result.error && result.error.message || 'torch probe failed';
	} else if (parsed.cpuWheel) {
		reason = 'torch CPU wheel installed; use Install model to reinstall CUDA PyTorch';
	} else if (!cudaVersion) {
		reason = 'torch is not compiled with CUDA enabled';
	} else if (!probe.available || deviceCount < 1) {
		reason = 'torch CUDA is not available';
	}
	return {
		available: !reason,
		reason,
		version: probe.version ? String(probe.version) : '',
		cuda_version: cudaVersion,
		device_count: deviceCount,
		error: probe.error || result.error && result.error.message || '',
	};
}

function pythonSitePackageDirs(pythonPath) {
	const fallback = [];
	if (pythonPath && fs.existsSync(pythonPath)) {
		const venvRoot = path.dirname(path.dirname(pythonPath));
		if (process.platform === 'win32') {
			fallback.push(path.join(venvRoot, 'Lib', 'site-packages'));
		} else {
			fallback.push(path.join(venvRoot, 'lib'));
		}
		const result = runSync(pythonPath, ['-c', 'import json, site; print(json.dumps(site.getsitepackages() + [site.getusersitepackages()]))']);
		if (!result.error && result.status === 0) {
			try {
				const parsed = JSON.parse(String(result.stdout || '[]'));
				return Array.from(new Set(parsed.concat(fallback).filter((entry) => entry && fs.existsSync(entry))));
			} catch (error) {}
		}
	}
	return fallback.filter((entry) => fs.existsSync(entry));
}

function cudaRuntimeDirs(pythonPath, config = settings()) {
	const dirs = [];
	const extra = String(config && config.cuda_paths || '').trim();
	if (extra) {
		dirs.push(...extra.split(path.delimiter).filter(Boolean));
	}
	for (const siteDir of pythonSitePackageDirs(pythonPath)) {
		for (const pkg of ['cublas', 'cudnn', 'cuda_runtime']) {
			for (const subdir of ['bin', 'lib']) {
				const candidate = path.join(siteDir, 'nvidia', pkg, subdir);
				if (fs.existsSync(candidate)) {
					dirs.push(candidate);
				}
			}
		}
	}
	return Array.from(new Set(dirs));
}

function envWithPrependedPath(dirs) {
	const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') || 'PATH';
	const cleanDirs = Array.from(new Set((dirs || []).filter(Boolean)));
	return {
		...process.env,
		[pathKey]: cleanDirs.concat(process.env[pathKey] || '').join(path.delimiter),
	};
}

function cudaRuntimeInfo(pythonPath, config = settings()) {
	if (!pythonPath || !fs.existsSync(pythonPath)) {
		return { available: false, reason: 'venv_missing', dirs: [], missing: [] };
	}
	const dirs = cudaRuntimeDirs(pythonPath, config);
	const env = envWithPrependedPath(dirs);
	const dlls = process.platform === 'win32'
		? ['cublas64_12.dll', 'cudnn64_9.dll']
		: ['libcublas.so.12', 'libcudnn.so.9'];
	const missing = dlls.filter((dll) => {
		if (dirs.some((dir) => fs.existsSync(path.join(dir, dll)))) {
			return false;
		}
		if (process.platform === 'win32') {
			const found = runSync('where.exe', [dll], { env });
			return !!found.error || found.status !== 0;
		}
		return true;
	});
	const probeScript = [
		'import json',
		'try:',
		' import ctranslate2',
		' print(json.dumps({"devices": ctranslate2.get_cuda_device_count(), "compute_types": sorted(list(ctranslate2.get_supported_compute_types("cuda"))) }))',
		'except Exception as exc:',
		' print(json.dumps({"error": str(exc)}))',
		' raise SystemExit(1)',
	].join('\n');
	const ctranslate = runSync(pythonPath, ['-c', probeScript], { env });
	let ctranslateInfo = {};
	try {
		ctranslateInfo = JSON.parse(String(ctranslate.stdout || '{}'));
	} catch (error) {}
	const devices = Number(ctranslateInfo.devices || 0) || 0;
	return {
		available: missing.length === 0 && !ctranslate.error && ctranslate.status === 0 && devices > 0,
		reason: missing.length ? `missing ${missing.join(', ')}` : (devices > 0 ? '' : 'no ctranslate2 CUDA device'),
		dirs,
		missing,
		devices,
		compute_types: Array.isArray(ctranslateInfo.compute_types) ? ctranslateInfo.compute_types : [],
		error: ctranslateInfo.error || ctranslate.error && ctranslate.error.message || '',
	};
}

function commandAvailable(command, args = ['--version']) {
	const result = runSync(command, args);
	if (!result.error && result.status === 0) {
		return true;
	}
	if (process.platform === 'win32') {
		const where = runSync('where.exe', [command]);
		return !where.error && where.status === 0 && String(where.stdout || '').trim() !== '';
	}
	return false;
}

function gpuInfo() {
	const result = runSync('nvidia-smi.exe', ['--query-gpu=name,memory.total,memory.free,driver_version', '--format=csv,noheader,nounits']);
	if (result.error || result.status !== 0) {
		return { available: false };
	}
	const line = String(result.stdout || '').split(/\r?\n/).map((item) => item.trim()).filter(Boolean)[0] || '';
	const parts = line.split(',').map((item) => item.trim());
	if (!parts.length) {
		return { available: false };
	}
	return {
		available: true,
		name: parts[0] || '',
		total_mb: Number(parts[1] || 0) || 0,
		free_mb: Number(parts[2] || 0) || 0,
		driver_version: parts[3] || '',
	};
}

function probe(config = settings()) {
	const python = discoverPython(config);
	const qwenPython = discoverQwenPython(config);
	const venvPython = venvPythonPath(config);
	const qwenVenvPython = qwenVenvPythonPath(config);
	const runtimeInstalled = hasPythonModule(venvPython, 'faster_whisper');
	const qwenRuntimeInstalled = hasPythonModule(qwenVenvPython, 'qwen_asr');
	const qwenTorchCuda = torchCudaInfo(qwenVenvPython);
	const venvExists = fs.existsSync(venvPython);
	const qwenVenvExists = fs.existsSync(qwenVenvPython);
	return {
		python,
		qwen_python: qwenPython,
		venv_path: config.venv_path,
		venv_python: venvPython,
		venv_exists: venvExists,
		qwen_venv_path: config.qwen_venv_path,
		qwen_venv_python: qwenVenvPython,
		qwen_venv_exists: qwenVenvExists,
		faster_whisper_installed: runtimeInstalled,
		qwen_asr_installed: qwenRuntimeInstalled,
		qwen_torch_cuda: qwenTorchCuda,
		ffmpeg_available: commandAvailable('ffmpeg.exe'),
		ffprobe_available: commandAvailable('ffprobe.exe'),
		gpu: gpuInfo(),
		cuda_runtime: venvExists ? cudaRuntimeInfo(venvPython, config) : { available: false, reason: 'venv_missing', dirs: [], missing: [] },
	};
}

function probeCacheKey(config) {
	return JSON.stringify({
		python_path: config.python_path || '',
		venv_path: config.venv_path || '',
		qwen_python_path: config.qwen_python_path || '',
		qwen_venv_path: config.qwen_venv_path || '',
		cuda_paths: config.cuda_paths || process.env.ALORBACH_ASR_CUDA_PATHS || '',
	});
}

function invalidateProbeCache() {
	probeCache = null;
}

function refreshProbeCache(config = settings()) {
	return cachedProbe(config, { refresh: true });
}

function lightRuntime(config = settings()) {
	const venvPython = venvPythonPath(config);
	return {
		checked: false,
		cached: false,
		python: { available: null, command: config.python_path || '', argsPrefix: [], source: '', version: '' },
		qwen_python: { available: null, command: config.qwen_python_path || '', argsPrefix: [], source: '', version: '' },
		venv_path: config.venv_path,
		venv_python: venvPython,
		venv_exists: fs.existsSync(venvPython),
		qwen_venv_path: config.qwen_venv_path,
		qwen_venv_python: qwenVenvPythonPath(config),
		qwen_venv_exists: fs.existsSync(qwenVenvPythonPath(config)),
		faster_whisper_installed: null,
		qwen_asr_installed: null,
		qwen_torch_cuda: { available: null, reason: '', version: '', cuda_version: '', device_count: 0 },
		ffmpeg_available: null,
		ffprobe_available: null,
		gpu: { available: null, checked: false },
		cuda_runtime: { available: null, checked: false, reason: 'not_checked', dirs: [], missing: [] },
	};
}

function cachedProbe(config = settings(), options = {}) {
	const now = Date.now();
	const ttlMs = Math.max(0, Number(options.ttlMs ?? DEFAULT_PROBE_TTL_MS) || 0);
	const key = probeCacheKey(config);
	if (!options.refresh && probeCache && probeCache.key === key && now < probeCache.expiresAt) {
		return { ...probeCache.value, checked: true, cached: true, cache_expires_at: probeCache.expiresAt };
	}
	const value = { ...probe(config), checked: true, cached: false, checked_at: new Date(now).toISOString() };
	probeCache = {
		key,
		value,
		expiresAt: now + ttlMs,
	};
	return { ...value, cache_expires_at: probeCache.expiresAt };
}

function runtimeForOptions(config, options = {}) {
	if (options.hardware) {
		return options.hardware;
	}
	if (options.refresh) {
		return cachedProbe(config, { refresh: true, ttlMs: options.ttlMs });
	}
	if (probeCache && probeCache.key === probeCacheKey(config) && Date.now() < probeCache.expiresAt) {
		return { ...probeCache.value, checked: true, cached: true, cache_expires_at: probeCache.expiresAt };
	}
	return lightRuntime(config);
}

function hfCacheRoots() {
	const roots = [];
	if (process.env.HF_HOME) {
		roots.push(path.join(process.env.HF_HOME, 'hub'));
	}
	if (process.env.HUGGINGFACE_HUB_CACHE) {
		roots.push(process.env.HUGGINGFACE_HUB_CACHE);
	}
	roots.push(path.join(os.homedir(), '.cache', 'huggingface', 'hub'));
	return Array.from(new Set(roots.filter(Boolean)));
}

function repoCacheName(repoId) {
	return `models--${String(repoId || '').replace(/\//g, '--')}`;
}

function newestSnapshot(repoId) {
	for (const root of hfCacheRoots()) {
		const snapshots = path.join(root, repoCacheName(repoId), 'snapshots');
		if (!fs.existsSync(snapshots)) {
			continue;
		}
		const entries = fs.readdirSync(snapshots, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => {
				const fullPath = path.join(snapshots, entry.name);
				let mtime = 0;
				try {
					mtime = fs.statSync(fullPath).mtimeMs;
				} catch (error) {}
				return { path: fullPath, mtime };
			})
			.sort((a, b) => b.mtime - a.mtime);
		if (entries[0]) {
			return entries[0].path;
		}
	}
	return '';
}

function pathHasFiles(rootPath, requiredFiles = []) {
	if (!rootPath || !fs.existsSync(rootPath)) {
		return false;
	}
	for (const file of requiredFiles) {
		if (!fs.existsSync(path.join(rootPath, file))) {
			return false;
		}
	}
	return true;
}

function qwenRequiredFiles() {
	return [
		'config.json',
		'generation_config.json',
		'preprocessor_config.json',
		'tokenizer_config.json',
		'vocab.json',
		'merges.txt',
	];
}

function resolveModelPathInfo(model, repoId, allowDownload, requiredFiles = []) {
	if (model.local_path && fs.existsSync(model.local_path)) {
		if (!requiredFiles.length || pathHasFiles(model.local_path, requiredFiles)) {
			return { path: model.local_path, incomplete_path: '', missing_files: [] };
		}
		return {
			path: allowDownload ? (repoId || model.id) : '',
			incomplete_path: model.local_path,
			missing_files: requiredFiles.filter((file) => !fs.existsSync(path.join(model.local_path, file))),
		};
	}
	const cached = repoId ? newestSnapshot(repoId) : '';
	if (cached) {
		if (!requiredFiles.length || pathHasFiles(cached, requiredFiles)) {
			return { path: cached, incomplete_path: '', missing_files: [] };
		}
		return {
			path: allowDownload ? (repoId || model.id) : '',
			incomplete_path: cached,
			missing_files: requiredFiles.filter((file) => !fs.existsSync(path.join(cached, file))),
		};
	}
	return { path: allowDownload ? (repoId || model.id) : '', incomplete_path: '', missing_files: [] };
}

function enabledModels(config = settings()) {
	return config.models.filter((entry) => entry && entry.id && entry.enabled !== false);
}

function transcriptionModels(config = settings()) {
	return enabledModels(config).filter((entry) => entry.provider !== 'qwen-aligner');
}

function modelIds(config = settings()) {
	return [MODEL_PREFIX, ...transcriptionModels(config).map((entry) => fullModelId(entry.id))];
}

function selectModel(requestedModel = MODEL_PREFIX, config = settings(), hardware = probe(config), migrated = {}) {
	const requestedSlug = modelSlug(requestedModel);
	const models = enabledModels(config);
	const describe = (model) => migrated[fullModelId(model.id)] || decorateSelection(model, config, hardware);
	if (requestedSlug) {
		const explicit = models.find((entry) => entry.id === requestedSlug);
		if (!explicit) {
			return { error: `Unknown or disabled Local ASR model: ${requestedModel}` };
		}
		return describe(explicit);
	}
	const defaultSlug = modelSlug(config.default_model);
	if (defaultSlug) {
		const defaultModel = models.find((entry) => entry.id === defaultSlug);
		if (!defaultModel) {
			return { error: `Unknown or disabled default Local ASR model: ${fullModelId(defaultSlug)}` };
		}
		if (defaultModel.provider === 'qwen-aligner') {
			return { error: `Default Local ASR model cannot be alignment-only: ${fullModelId(defaultSlug)}` };
		}
		return describe(defaultModel);
	}
	const sorted = models.slice().sort((a, b) => Number(b.min_vram_mb || 0) - Number(a.min_vram_mb || 0));
	let offloadCandidate = null;
	for (const model of sorted) {
		if (model.provider === 'qwen-aligner') {
			continue;
		}
		const selected = describe(model);
		if (selected.sandbox) {
			if (selected.configured) return selected;
			continue;
		}
		if (selected.ready && selected.cpu_offload) {
			offloadCandidate = offloadCandidate || selected;
			continue;
		}
		if (selected.ready || (selected.provider === 'faster-whisper' && (selected.model_path || config.allow_model_downloads))) {
			return selected;
		}
	}
	if (offloadCandidate) {
		return offloadCandidate;
	}
	const firstWhisper = sorted.find((model) => (model.provider || 'faster-whisper') === 'faster-whisper');
	const fallback = firstWhisper || sorted[0];
	return fallback ? describe(fallback) : { error: 'No Local ASR models are enabled.' };
}

function decorateSelection(model, config, hardware) {
	const provider = model.provider || 'faster-whisper';
	if (provider === 'qwen-asr') {
		return decorateQwenSelection(model, config, hardware);
	}
	if (provider === 'qwen-aligner') {
		return decorateQwenAlignerSelection(model, config, hardware);
	}
	const gpu = hardware.gpu || {};
	const cudaRuntime = hardware.cuda_runtime || {};
	const cudaUsable = gpu.available && cudaRuntime.available !== false;
	const wouldUseCuda = model.preferred_device === 'cuda' || (model.preferred_device === 'auto' && gpu.available && Number(gpu.free_mb || 0) >= Number(model.min_vram_mb || 0));
	const wantsCuda = wouldUseCuda && cudaUsable;
	const device = wantsCuda ? 'cuda' : 'cpu';
	const repoId = device === 'cuda' && model.gpu_repo_id ? model.gpu_repo_id : model.repo_id;
	const cachedModelPath = resolveModelPath(model, repoId, false);
	const modelPath = cachedModelPath || (config.allow_model_downloads ? (repoId || model.id) : '');
	return {
		...model,
		model_id: fullModelId(model.id),
		device,
		compute_type: device === 'cuda' ? 'float16' : 'int8',
		repo_id: repoId || model.repo_id,
		model_path: modelPath,
		allow_download: config.allow_model_downloads && !cachedModelPath,
		ready: !!modelPath,
		cuda_blocked_reason: wouldUseCuda && !cudaUsable ? (cudaRuntime.reason || 'CUDA runtime unavailable') : '',
	};
}

function qwenGpuState(model, config, hardware) {
	const gpu = hardware.gpu || {};
	const hasEnoughVram = gpu.available && Number(gpu.free_mb || 0) >= Number(model.min_vram_mb || 0);
	if (!gpu.available) {
		return { blocked_reason: 'NVIDIA GPU unavailable', cpu_offload: false, has_enough_vram: false };
	}
	if (!hasEnoughVram) {
		if (config.allow_qwen_cpu_offload) {
			return { blocked_reason: '', cpu_offload: true, has_enough_vram: false };
		}
		return { blocked_reason: `insufficient free VRAM (${Number(gpu.free_mb || 0) || 0} MB free, ${Number(model.min_vram_mb || 0) || 0} MB required)`, cpu_offload: false, has_enough_vram: false };
	}
	return { blocked_reason: '', cpu_offload: false, has_enough_vram: true };
}

function decorateQwenSelection(model, config, hardware) {
	const gpuState = qwenGpuState(model, config, hardware);
	const modelPathInfo = resolveModelPathInfo(model, model.repo_id, config.allow_model_downloads, qwenRequiredFiles());
	const alignerEntry = {
		local_path: model.aligner_local_path,
		id: model.aligner_repo_id || 'Qwen/Qwen3-ForcedAligner-0.6B',
	};
	const alignerPathInfo = resolveModelPathInfo(alignerEntry, model.aligner_repo_id, config.allow_model_downloads, qwenRequiredFiles());
	const modelPath = modelPathInfo.path;
	const alignerPath = alignerPathInfo.path;
	return {
		...model,
		provider: 'qwen-asr',
		model_id: fullModelId(model.id),
		device: gpuState.cpu_offload ? 'cuda+cpu' : 'cuda',
		device_map: gpuState.cpu_offload ? 'auto' : 'cuda:0',
		cpu_offload: gpuState.cpu_offload,
		gpu_free_mb: Number((hardware.gpu || {}).free_mb || 0) || 0,
		compute_type: 'bfloat16',
		repo_id: model.repo_id,
		model_path: modelPath,
		aligner_repo_id: model.aligner_repo_id,
		aligner_model_path: alignerPath,
		allow_download: config.allow_model_downloads && (modelPath === (model.repo_id || model.id) || alignerPath === (model.aligner_repo_id || '')),
		ready: !gpuState.blocked_reason && !!modelPath && !!alignerPath,
		cuda_blocked_reason: gpuState.blocked_reason,
		incomplete_model_path: modelPathInfo.incomplete_path,
		incomplete_model_missing_files: modelPathInfo.missing_files,
		incomplete_aligner_path: alignerPathInfo.incomplete_path,
		incomplete_aligner_missing_files: alignerPathInfo.missing_files,
	};
}

function decorateQwenAlignerSelection(model, config, hardware) {
	const gpuState = qwenGpuState(model, config, hardware);
	const modelPathInfo = resolveModelPathInfo(model, model.repo_id, config.allow_model_downloads, qwenRequiredFiles());
	const modelPath = modelPathInfo.path;
	return {
		...model,
		provider: 'qwen-aligner',
		model_id: fullModelId(model.id),
		device: gpuState.cpu_offload ? 'cuda+cpu' : 'cuda',
		device_map: gpuState.cpu_offload ? 'auto' : 'cuda:0',
		cpu_offload: gpuState.cpu_offload,
		gpu_free_mb: Number((hardware.gpu || {}).free_mb || 0) || 0,
		compute_type: 'bfloat16',
		repo_id: model.repo_id,
		model_path: modelPath,
		aligner_repo_id: model.repo_id,
		aligner_model_path: modelPath,
		allow_download: config.allow_model_downloads && modelPath === (model.repo_id || model.id),
		ready: !gpuState.blocked_reason && !!modelPath,
		cuda_blocked_reason: gpuState.blocked_reason,
		incomplete_model_path: modelPathInfo.incomplete_path,
		incomplete_model_missing_files: modelPathInfo.missing_files,
	};
}

function candidateModelsForRequest(requestedModel, config) {
	const requestedSlug = modelSlug(requestedModel);
	const models = enabledModels(config);
	if (requestedSlug) {
		return models.filter((entry) => entry.id === requestedSlug);
	}
	return models.slice().sort((a, b) => Number(b.min_vram_mb || 0) - Number(a.min_vram_mb || 0));
}

function requestCouldUseCuda(requestedModel, config, hardware) {
	const gpu = hardware.gpu || {};
	if (!gpu.available) {
		return false;
	}
	return candidateModelsForRequest(requestedModel, config).some((model) => (
		model.preferred_device === 'cuda'
		|| (model.preferred_device === 'auto' && Number(gpu.free_mb || 0) >= Number(model.min_vram_mb || 0))
	));
}

function cpuFallbackSelection(selected, config, hardware) {
	const entry = enabledModels(config).find((model) => model.id === selected.id);
	if (!entry) {
		return { error: `Unknown or disabled Local ASR model: ${selected.model_id}` };
	}
	return decorateSelection({ ...entry, preferred_device: 'cpu' }, config, {
		...hardware,
		gpu: { available: false },
		cuda_runtime: { available: false, reason: 'CPU fallback requested', dirs: [], missing: [] },
	});
}

function isCudaRuntimeFailure(run) {
	const output = `${run && run.stderr || ''}\n${run && run.stdout || ''}\n${run && run.error && run.error.message || ''}`.toLowerCase();
	return output.includes('cublas') || output.includes('cudnn') || output.includes('cuda') && output.includes('not found');
}

function resolveModelPath(model, repoId, allowDownload) {
	if (model.local_path && fs.existsSync(model.local_path)) {
		return model.local_path;
	}
	const cached = repoId ? newestSnapshot(repoId) : '';
	if (cached) {
		return cached;
	}
	return allowDownload ? (repoId || model.id) : '';
}

function commandDetails(result, extra = {}) {
	const stdout = String(result && result.stdout || '').trim();
	const stderr = String(result && result.stderr || '').trim();
	const error = result && result.error ? (result.error.message || String(result.error)) : '';
	const python = extra.python || '';
	return {
		...extra,
		python,
		python_exists: python ? fs.existsSync(python) : extra.python_exists,
		status: result && result.status != null ? result.status : null,
		error,
		stdout: stdout.slice(-8000),
		stderr: stderr.slice(-8000),
		log: [stderr, stdout, error].filter(Boolean).join('\n').slice(-12000),
	};
}

function setupFailure(code, message, result, extra = {}) {
	const details = commandDetails(result, extra);
	appendLog('asr-setup', message, { code, ...details });
	return { success: false, category: 'configuration', code, message, details };
}

function cleanupTempDir(tempDir) {
	if (!tempDir) return;
	try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (error) {}
}

function verifySnapshotPath(snapshotPath, requiredFiles = []) {
	if (!snapshotPath || !fs.existsSync(snapshotPath)) {
		return { valid: false, path: snapshotPath || '', missing_files: requiredFiles };
	}
	if (!requiredFiles.length) {
		return { valid: true, path: snapshotPath, missing_files: [] };
	}
	const missing = requiredFiles.filter((file) => !fs.existsSync(path.join(snapshotPath, file)));
	return { valid: missing.length === 0, path: snapshotPath, missing_files: missing };
}

function persistModelSnapshotPaths(config, modelId, downloaded) {
	const models = (config.models || []).map((entry) => {
		if (entry.id !== modelId) return entry;
		const next = { ...entry };
		for (const item of downloaded) {
			if (item.repo_id === entry.repo_id) next.local_path = item.path;
			if (item.repo_id === entry.aligner_repo_id) next.aligner_local_path = item.path;
		}
		return next;
	});
	return saveSettings({ ...config, models });
}

async function qwenEvaluateCudaTorch(run, venvPython, emit, pythonVersion) {
	const evaluated = await evaluateCudaTorch(run, venvPython, emit, {
		indexUrl: qwenTorchIndexUrl(),
		pythonVersion,
		cpuTorchCode: 'qwen_asr_cpu_torch',
		cpuTorchMessage: `pip installed a CPU PyTorch wheel instead of a CUDA build from ${qwenTorchIndexUrl()}. Local Qwen ASR does not fall back to CPU.`,
		cudaUnavailableCode: 'qwen_asr_torch_cuda_unavailable',
		cudaUnavailableMessage: 'CUDA PyTorch is installed but torch.cuda is not usable for Local Qwen ASR.',
	});
	if (!evaluated.success) {
		return setupFailure(evaluated.code, evaluated.message, evaluated.result, evaluated.extras);
	}
	return { success: true, torch: evaluated.torch };
}

function runAsync(command, args, options = {}) {
	const onOutput = typeof options.onOutput === 'function' ? options.onOutput : () => {};
	return new Promise((resolve) => {
		const stdoutCollector = createBoundedCollector({
			maxChars: Number(process.env.ALORBACH_ASR_OUTPUT_MAX_CHARS || 1024 * 1024),
		});
		const stderrCollector = createBoundedCollector({
			maxChars: Number(process.env.ALORBACH_ASR_OUTPUT_MAX_CHARS || 1024 * 1024),
		});
		let spawnError = null;
		let timedOut = false;
		let child;
		try {
			child = spawn(command, args, {
				cwd: options.cwd || undefined,
				windowsHide: true,
				shell: false,
				stdio: [options.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
				env: { ...process.env, ...(options.env || {}) },
			});
		} catch (error) {
			appendLog('server', 'ASR child process spawn failed.', { error: safeError(error), command, args });
			resolve({ stdout: '', stderr: '', status: null, signal: null, error });
			return;
		}
		if (options.input && child.stdin) {
			if (typeof child.stdin.once === 'function') child.stdin.once('error', () => {});
			child.stdin.end(options.input);
		}
		const timer = options.timeout ? setTimeout(() => {
			timedOut = true;
			killProcessTree(child);
		}, options.timeout) : null;
		if (timer && typeof timer.unref === 'function') {
			timer.unref();
		}
		const detachAbort = attachProcessAbort(child, options.signal);
		child.stdout.on('data', (chunk) => {
			const text = String(chunk || '');
			stdoutCollector.append(text);
			onOutput('stdout', text);
		});
		child.stderr.on('data', (chunk) => {
			const text = String(chunk || '');
			stderrCollector.append(text);
			onOutput('stderr', text);
		});
		child.once('error', (error) => {
			spawnError = error;
		});
		child.once('close', (status, signal) => {
			detachAbort();
			if (timer) {
				clearTimeout(timer);
			}
			const stdout = stdoutCollector.value();
			const stderr = stderrCollector.value();
			const stdoutStats = stdoutCollector.stats();
			const stderrStats = stderrCollector.stats();
			if (stdoutStats.truncated_chars || stderrStats.truncated_chars) {
				appendLog('server', 'ASR child process output was truncated.', {
					stdout: stdoutStats,
					stderr: stderrStats,
					status,
					signal,
				});
			}
			resolve({ stdout, stderr, status, signal, error: spawnError || (timedOut ? new Error('Local Whisper execution timed out.') : null) });
		});
	});
}

async function ensureRuntime(config = settings(), session = {}, options = {}) {
	const installPackages = options.installPackages === true;
	const emit = typeof session.appendSessionOutput === 'function' ? session.appendSessionOutput : () => {};
	const run = options.runAsync || runAsync;
	const venvPython = venvPythonPath(config);
	if (!fs.existsSync(venvPython)) {
		if (!installPackages) {
			return { success: false, category: 'configuration', code: 'asr_venv_missing', message: JOB_RUNTIME_MESSAGE, details: { probe: probe(config), venv_path: config.venv_path } };
		}
		const python = discoverPython(config);
		if (!python.available) {
			return { success: false, category: 'configuration', code: 'asr_python_missing', message: 'Python 3.10+ was not found for Local Whisper setup.', details: { probe: probe(config) } };
		}
		emit('stdout', `Creating Local Whisper Python environment at ${config.venv_path}\n`);
		fs.mkdirSync(path.dirname(config.venv_path), { recursive: true });
		const created = await run(python.command, [...python.argsPrefix, '-m', 'venv', config.venv_path], { timeout: SETUP_TIMEOUT_MS, onOutput: emit });
		if (created.error || created.status !== 0) {
			return { success: false, category: 'configuration', code: 'asr_venv_failed', message: 'Local Whisper Python environment could not be created.', details: created };
		}
	}
	const needsFasterWhisper = !hasPythonModule(venvPython, 'faster_whisper');
	const needsHfHub = !hasPythonModule(venvPython, 'huggingface_hub');
	if (needsFasterWhisper || needsHfHub) {
		if (!installPackages) {
			return { success: false, category: 'configuration', code: needsFasterWhisper ? 'asr_runtime_missing' : 'asr_hf_hub_missing', message: JOB_RUNTIME_MESSAGE, details: { probe: probe(config), venv_path: config.venv_path } };
		}
		await run(venvPython, ['-m', 'pip', 'install', '--disable-pip-version-check', '--upgrade', 'pip'], { timeout: SETUP_TIMEOUT_MS, onOutput: emit });
		if (needsFasterWhisper) {
			emit('stdout', 'Installing faster-whisper in the Local Whisper Python environment.\n');
			const installed = await run(venvPython, ['-m', 'pip', 'install', '--disable-pip-version-check', '--progress-bar', 'off', 'faster-whisper'], { timeout: SETUP_TIMEOUT_MS, onOutput: emit });
			if (installed.error || installed.status !== 0) {
				return { success: false, category: 'configuration', code: 'asr_runtime_install_failed', message: 'faster-whisper could not be installed.', details: installed };
			}
		}
		if (needsHfHub) {
			emit('stdout', 'Installing huggingface_hub in the Local Whisper Python environment.\n');
			const installed = await run(venvPython, ['-m', 'pip', 'install', '--disable-pip-version-check', '--progress-bar', 'off', 'huggingface_hub'], { timeout: SETUP_TIMEOUT_MS, onOutput: emit });
			if (installed.error || installed.status !== 0) {
				return { success: false, category: 'configuration', code: 'asr_hf_hub_install_failed', message: 'huggingface_hub could not be installed for Local Whisper.', details: installed };
			}
		}
	}
	const cudaRuntime = await ensureCudaRuntime(config, venvPython, session, { installPackages, runAsync: run });
	if (installPackages && cudaRuntime.details && (cudaRuntime.details.error || cudaRuntime.details.status !== 0)) {
		return { success: false, category: 'configuration', code: 'asr_cuda_runtime_install_failed', message: cudaRuntime.message || 'Local Whisper CUDA runtime packages could not be installed.', details: cudaRuntime };
	}
	if (installPackages && !cudaRuntime.cuda_runtime?.available) {
		emit('stderr', `${cudaRuntime.message || 'CUDA runtime unavailable on this host; Whisper will use CPU/int8 when transcribing.'}\n`);
	}
	return { success: true, python: venvPython };
}

async function installQwenCudaTorchStack(config, venvPython, session, run) {
	const emit = typeof session.appendSessionOutput === 'function' ? session.appendSessionOutput : () => {};
	await run(venvPython, ['-m', 'pip', 'install', '--disable-pip-version-check', '--upgrade', 'pip'], { timeout: SETUP_TIMEOUT_MS, onOutput: emit });
	const versionResult = await run(venvPython, ['-V'], { timeout: 15000, onOutput: emit });
	const pythonVersion = String(versionResult.stdout || versionResult.stderr || '').trim();
	emit('stdout', 'Removing any existing CPU PyTorch wheels so pip cannot keep 2.x+cpu.\n');
	await run(venvPython, ['-m', 'pip', 'uninstall', '-y', 'torch', 'torchvision', 'torchaudio'], { timeout: 120000, onOutput: emit });
	emit('stdout', `Installing CUDA PyTorch for Local Qwen ASR (${pythonVersion || venvPython}) from ${qwenTorchIndexUrl()} only.\n`);
	const torch = await run(venvPython, ['-m', 'pip', 'install', '--disable-pip-version-check', '--progress-bar', 'off', '--force-reinstall', '--no-cache-dir', 'torch', 'torchvision', '--index-url', qwenTorchIndexUrl()], { timeout: SETUP_TIMEOUT_MS, onOutput: emit });
	if (torch.error || torch.status !== 0) {
		return setupFailure('qwen_asr_torch_cuda_install_failed', 'CUDA PyTorch could not be installed for Local Qwen ASR.', torch, { python: venvPython, python_version: pythonVersion, index_url: qwenTorchIndexUrl() });
	}
	const firstProbe = await qwenEvaluateCudaTorch(run, venvPython, emit, pythonVersion);
	if (!firstProbe.success) return firstProbe;
	const freeze = await run(venvPython, ['-m', 'pip', 'freeze'], { timeout: 30000, onOutput: emit });
	const constraintText = torchConstraintText(freeze && freeze.stdout, firstProbe.torch && firstProbe.torch.version);
	if (!/^torch==/im.test(constraintText)) {
		return setupFailure('qwen_asr_torch_constraint_failed', 'CUDA PyTorch was installed but could not be pinned before qwen-asr install.', freeze, { python: venvPython, python_version: pythonVersion, torch: firstProbe.torch });
	}
	const torchConstraintFile = constraintPath(config.qwen_venv_path);
	fs.mkdirSync(config.qwen_venv_path, { recursive: true });
	fs.writeFileSync(torchConstraintFile, constraintText);
	const needsQwen = !hasPythonModule(venvPython, 'qwen_asr');
	const needsHfHub = !hasPythonModule(venvPython, 'huggingface_hub');
	if (needsQwen || needsHfHub) {
		emit('stdout', `Installing qwen-asr packages with CUDA PyTorch pinned at ${String(firstProbe.torch && firstProbe.torch.version || 'installed')}.\n`);
		const packages = ['qwen-asr', 'huggingface_hub'];
		const installed = await run(venvPython, ['-m', 'pip', 'install', '--disable-pip-version-check', '--progress-bar', 'off', '--constraint', torchConstraintFile, ...packages], { timeout: SETUP_TIMEOUT_MS, onOutput: emit });
		if (installed.error || installed.status !== 0) {
			return setupFailure('qwen_asr_runtime_install_failed', 'qwen-asr could not be installed.', installed, { python: venvPython, python_version: pythonVersion, constraint: torchConstraintFile });
		}
	}
	const afterPackages = await qwenEvaluateCudaTorch(run, venvPython, emit, pythonVersion);
	if (!afterPackages.success) return afterPackages;
	return { success: true, python: venvPython, torch_cuda: torchCudaInfo(venvPython) };
}

async function ensureQwenTorchCuda(config = settings(), pythonPath, session = {}, options = {}) {
	const info = torchCudaInfo(pythonPath);
	if (info.available) {
		return { success: true, installed: false, torch_cuda: info };
	}
	if (!options.installPackages) {
		return {
			success: false,
			category: 'configuration',
			code: info.version && info.version.toLowerCase().includes('+cpu') ? 'qwen_asr_cpu_torch' : 'qwen_asr_torch_cuda_missing',
			message: `Local Qwen ASR requires a CUDA-enabled PyTorch build, but the current torch install is not usable: ${info.reason || 'torch CUDA unavailable'}. ${JOB_RUNTIME_MESSAGE}`,
			details: { torch_cuda: info },
		};
	}
	const run = options.runAsync || runAsync;
	return installQwenCudaTorchStack(config, pythonPath, session, run);
}

async function ensureQwenRuntime(config = settings(), session = {}, options = {}) {
	const installPackages = options.installPackages === true;
	const emit = typeof session.appendSessionOutput === 'function' ? session.appendSessionOutput : () => {};
	const run = options.runAsync || runAsync;
	const venvPython = qwenVenvPythonPath(config);
	if (!fs.existsSync(venvPython)) {
		if (!installPackages) {
			return { success: false, category: 'configuration', code: 'qwen_asr_venv_missing', message: JOB_RUNTIME_MESSAGE, details: { probe: probe(config), venv_path: config.qwen_venv_path } };
		}
		const python = discoverQwenPython(config);
		if (!python.available) {
			return { success: false, category: 'configuration', code: 'qwen_asr_python_missing', message: 'Python 3.12+ was not found for Local Qwen ASR setup.', details: { probe: probe(config) } };
		}
		emit('stdout', `Creating Local Qwen ASR Python environment at ${config.qwen_venv_path}\n`);
		fs.mkdirSync(path.dirname(config.qwen_venv_path), { recursive: true });
		const created = await run(python.command, [...python.argsPrefix, '-m', 'venv', config.qwen_venv_path], { timeout: SETUP_TIMEOUT_MS, onOutput: emit });
		if (created.error || created.status !== 0) {
			return { success: false, category: 'configuration', code: 'qwen_asr_venv_failed', message: 'Local Qwen ASR Python environment could not be created.', details: created };
		}
	}
	if (!hasPythonModule(venvPython, 'qwen_asr') || !hasPythonModule(venvPython, 'huggingface_hub') || !torchCudaInfo(venvPython).available) {
		if (!installPackages) {
			const code = !hasPythonModule(venvPython, 'qwen_asr') ? 'qwen_asr_runtime_missing' : (!hasPythonModule(venvPython, 'huggingface_hub') ? 'asr_hf_hub_missing' : 'qwen_asr_torch_cuda_missing');
			return { success: false, category: 'configuration', code, message: JOB_RUNTIME_MESSAGE, details: { probe: probe(config), venv_path: config.qwen_venv_path } };
		}
		const installed = await installQwenCudaTorchStack(config, venvPython, session, run);
		if (!installed.success) return installed;
		return { success: true, python: venvPython };
	}
	return { success: true, python: venvPython };
}

async function ensureCudaRuntime(config = settings(), pythonPath, session = {}, options = {}) {
	const installPackages = options.installPackages === true;
	const emit = typeof session.appendSessionOutput === 'function' ? session.appendSessionOutput : () => {};
	const run = options.runAsync || runAsync;
	let info = cudaRuntimeInfo(pythonPath, config);
	if (info.available) {
		return { success: true, installed: false, cuda_runtime: info };
	}
	if (!installPackages) {
		return { success: false, installed: false, cuda_runtime: info, message: `CUDA runtime packages are missing: ${info.reason || 'runtime unavailable'}` };
	}
	emit('stdout', `Installing Local Whisper CUDA runtime packages (${info.reason || 'CUDA DLLs missing'}).\n`);
	const installed = await run(pythonPath, ['-m', 'pip', 'install', '--disable-pip-version-check', '--progress-bar', 'off', 'nvidia-cublas-cu12', 'nvidia-cudnn-cu12'], { timeout: SETUP_TIMEOUT_MS, onOutput: emit });
	if (installed.error || installed.status !== 0) {
		return { success: false, installed: false, cuda_runtime: info, message: 'CUDA runtime packages could not be installed.', details: installed };
	}
	info = cudaRuntimeInfo(pythonPath, config);
	return { success: info.available, installed: true, cuda_runtime: info, message: info.available ? '' : `CUDA runtime packages are installed but unusable: ${info.reason || 'runtime unavailable'}` };
}

async function transcribe(payload, session = {}) {
	// Branch before host probes, model resolution, installers and decoders.
	// An opted-in request never falls back to a host runtime after failure.
	if (legacySandbox.enabled()) return legacySandbox.transcribe(payload, settings(), session);
	const config = settings();
	const requestedModel = payload.model || MODEL_PREFIX;
	const requestedSlug = modelSlug(requestedModel);
	const migrated = legacySandbox.describeMigrated(config);
	const sandboxSelected = migrated[fullModelId(requestedSlug || modelSlug(config.default_model))];
	if (sandboxSelected) return legacySandbox.transcribe({ ...payload, model: sandboxSelected.model_id }, config, session);
	const audioBase64 = String(payload.audio_base64 || '');
	if (!audioBase64 || audioBase64.length > MAX_AUDIO_BASE64_LENGTH) {
		return { success: false, category: 'validation', message: 'Audio payload is missing or too large.' };
	}
	if (requestedSlug && !enabledModels(config).some((model) => model.id === requestedSlug)) {
		return { success: false, category: 'validation', code: 'asr_model_unavailable', message: `Unknown or disabled Local ASR model: ${requestedModel}` };
	}
	let audioBytes;
	try {
		audioBytes = Buffer.from(audioBase64, 'base64');
	} catch (error) {
		return { success: false, category: 'validation', message: 'Audio payload is not valid base64.' };
	}
	if (!audioBytes.length) {
		return { success: false, category: 'validation', message: 'Audio payload is empty.' };
	}
	let hardware = probe(config);
	let selected = selectModel(requestedModel, config, hardware, migrated);
	if (selected.error) {
		return { success: false, category: 'validation', code: 'asr_model_unavailable', message: selected.error };
	}
	if (selected.sandbox) return legacySandbox.transcribe({ ...payload, model: selected.model_id }, config, session);
	if (selected.provider === 'qwen-asr') {
		return transcribeQwen(payload, audioBytes, selected, config, hardware, session);
	}
	if (selected.provider === 'qwen-aligner') {
		return alignQwen(payload, audioBytes, selected, config, hardware, session);
	}
	const runtime = await ensureRuntime(config, session, { installPackages: false });
	if (!runtime.success) {
		return runtime;
	}
	if (requestCouldUseCuda(requestedModel, config, hardware) && !(hardware.cuda_runtime || {}).available) {
		const cudaRuntime = await ensureCudaRuntime(config, runtime.python, session, { installPackages: false });
		if (!cudaRuntime.success && typeof session.appendSessionOutput === 'function') {
			session.appendSessionOutput('stderr', `${cudaRuntime.message || 'CUDA runtime unavailable; falling back to CPU.'}\n`);
		}
		hardware = probe(config);
		selected = selectModel(requestedModel, config, hardware, migrated);
		if (selected.error) {
			return { success: false, category: 'validation', code: 'asr_model_unavailable', message: selected.error };
		}
		if (selected.sandbox) return legacySandbox.transcribe({ ...payload, model: selected.model_id }, config, session);
	}
	if (!selected.model_path) {
		return { success: false, category: 'configuration', code: 'asr_model_missing', message: `Local Whisper model ${selected.model_id} is not cached or configured. Allow ASR model downloads or set a local model path on the Local ASR page of the status page.`, details: { selected, hardware } };
	}
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alorbach-whisper-transcribe-'));
	try {
		const audioPath = path.join(tempDir, `audio.${audioExtensionForFormat(payload.audio_format)}`);
		fs.writeFileSync(audioPath, audioBytes);
		const debugLogDirs = [];
	async function runSelected(modelSelection) {
		const request = {
			audio_path: audioPath,
			model: modelSelection.model_path,
			device: modelSelection.device,
			compute_type: modelSelection.compute_type,
			allow_download: modelSelection.allow_download,
			language: payload.language || payload.locale || '',
			cpu_threads: config.cpu_threads,
			num_workers: config.num_workers,
			beam_size: config.beam_size,
			best_of: config.best_of,
			vad_filter: config.vad_filter,
			condition_on_previous_text: config.condition_on_previous_text,
		};
		const debugLog = beginLocalModelDebugLog({
			kind: 'asr-whisper',
			model: modelSelection.model_id,
			provider: 'faster-whisper',
			requestId: session.requestId,
			route: '/v1/transcribe',
		});
		if (debugLog) {
			debugLogDirs.push(debugLog.dir);
			debugLog.writePrompt(JSON.stringify(request, null, 2));
			debugLog.writeJson('request', {
				...request,
				audio_bytes: audioBytes.length,
			});
		}
		if (typeof session.appendSessionOutput === 'function') {
			session.appendSessionOutput('stdout', `Local Whisper ${modelSelection.model_id} on ${modelSelection.device}/${modelSelection.compute_type}\n`);
		}
		const run = await runAsync(runtime.python, [RUNNER_PATH], {
			cwd: tempDir,
			timeout: transcribeTimeoutMs(),
			input: JSON.stringify(request),
			env: modelSelection.device === 'cuda' ? envWithPrependedPath((hardware.cuda_runtime || {}).dirs || []) : undefined,
			onOutput: session.appendSessionOutput,
			signal: session.signal,
		});
		if (debugLog) {
			debugLog.writeOutput(run.stdout || '');
			debugLog.writeStdout(run.stdout || '');
			debugLog.writeStderr(run.stderr || '');
			debugLog.finish({
				status: run.status,
				signal: run.signal || '',
				error: run.error && (run.error.message || String(run.error)) || '',
				device: modelSelection.device,
				compute_type: modelSelection.compute_type,
			});
		}
		return run;
	}
	let run = await runSelected(selected);
	if ((run.error || run.status !== 0) && selected.device === 'cuda' && isCudaRuntimeFailure(run)) {
		const fallback = cpuFallbackSelection(selected, config, hardware);
		if (!fallback.error && fallback.model_path) {
			if (typeof session.appendSessionOutput === 'function') {
				session.appendSessionOutput('stderr', 'CUDA runtime failed while loading Local Whisper; retrying on CPU/int8.\n');
			}
			selected = fallback;
			run = await runSelected(selected);
		}
	}
	if (run.error || run.status !== 0) {
		return { success: false, category: 'asr_runtime', code: 'asr_transcribe_failed', message: 'Local Whisper transcription failed.', details: { stdout: run.stdout, stderr: run.stderr, status: run.status, signal: run.signal, error: run.error && run.error.message, selected, debug_log_dirs: debugLogDirs } };
	}
	let parsed;
	try {
		parsed = JSON.parse(String(run.stdout || '').trim());
	} catch (error) {
		return { success: false, category: 'output_detection', code: 'asr_invalid_output', message: 'Local Whisper did not return valid JSON.', details: { stdout: run.stdout, stderr: run.stderr, debug_log_dirs: debugLogDirs } };
	}
	const words = Array.isArray(parsed.words) ? parsed.words.filter((item) => item && item.word && Number.isFinite(Number(item.start)) && Number.isFinite(Number(item.end))).map((item) => ({
		word: String(item.word).trim(),
		start: Number(item.start),
		end: Number(item.end),
	})) : [];
	if (!words.length) {
		return { success: false, category: 'output_detection', code: 'asr_transcription_missing_timestamps', message: 'Local Whisper transcription did not return explicit per-word start and end timing.', details: { stdout: run.stdout, stderr: run.stderr, debug_log_dirs: debugLogDirs } };
	}
	return {
		success: true,
		response: {
			text: String(parsed.text || '').trim() || words.map((item) => item.word).join(' '),
			words,
			model: selected.model_id,
			duration_seconds: Number(payload.duration_seconds || parsed.duration || 0) || undefined,
			local_codex: true,
			provider_details: {
				asr_provider: 'faster-whisper',
				language: parsed.language || undefined,
				language_probability: parsed.language_probability ?? undefined,
				device: selected.device,
				compute_type: selected.compute_type,
				model_path: selected.model_path,
				debug_log_dir: debugLogDirs[debugLogDirs.length - 1] || undefined,
				debug_log_dirs: debugLogDirs,
			},
		},
	};
	} finally {
		cleanupTempDir(tempDir);
	}
}

async function transcribeQwen(payload, audioBytes, selected, config, hardware, session = {}) {
	if (selected.cuda_blocked_reason) {
		return {
			success: false,
			category: 'configuration',
			code: 'qwen_asr_cuda_required',
			message: `Local Qwen ASR requires CUDA with enough free VRAM: ${selected.cuda_blocked_reason}.`,
			details: { selected, hardware },
		};
	}
	if (selected.incomplete_model_path && !selected.allow_download) {
		return {
			success: false,
			category: 'configuration',
			code: 'qwen_asr_model_incomplete',
			message: `Local Qwen ASR model cache is incomplete at ${selected.incomplete_model_path}. Missing files: ${(selected.incomplete_model_missing_files || []).join(', ') || 'required processor files'}. Allow ASR model downloads or clear/redownload the Hugging Face cache snapshot.`,
			details: { selected, hardware },
		};
	}
	if (selected.incomplete_aligner_path && !selected.allow_download) {
		return {
			success: false,
			category: 'configuration',
			code: 'qwen_asr_aligner_incomplete',
			message: `Local Qwen ASR aligner cache is incomplete at ${selected.incomplete_aligner_path}. Missing files: ${(selected.incomplete_aligner_missing_files || []).join(', ') || 'required processor files'}. Allow ASR model downloads or clear/redownload the Hugging Face cache snapshot.`,
			details: { selected, hardware },
		};
	}
	if (!selected.model_path) {
		return {
			success: false,
			category: 'configuration',
			code: 'qwen_asr_model_missing',
			message: `Local Qwen ASR model ${selected.model_id} is not cached or configured. Allow ASR model downloads or set a local model path on the Local ASR page of the status page.`,
			details: { selected, hardware },
		};
	}
	if (!selected.aligner_model_path) {
		return {
			success: false,
			category: 'configuration',
			code: 'qwen_asr_aligner_missing',
			message: `Local Qwen ASR aligner ${selected.aligner_repo_id} is not cached or configured. Allow ASR model downloads or set an aligner local path on the Local ASR page of the status page.`,
			details: { selected, hardware },
		};
	}
	const runtime = await ensureQwenRuntime(config, session, { installPackages: false });
	if (!runtime.success) {
		return runtime;
	}
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alorbach-qwen-transcribe-'));
	try {
		const audioPath = path.join(tempDir, `audio.${audioExtensionForFormat(payload.audio_format)}`);
		fs.writeFileSync(audioPath, audioBytes);
	const request = {
		audio_path: audioPath,
		model: selected.model_path,
		aligner_model: selected.aligner_model_path,
		allow_download: selected.allow_download,
		language: payload.language || payload.locale || '',
		compute_type: selected.compute_type,
		device_map: selected.device_map,
		gpu_free_mb: selected.gpu_free_mb,
		cpu_offload: selected.cpu_offload,
		chunk_seconds: config.qwen_chunk_seconds,
		max_word_duration_seconds: config.qwen_max_word_duration_seconds,
		mode: 'transcribe',
	};
	if (typeof session.appendSessionOutput === 'function') {
		session.appendSessionOutput('stdout', `Local Qwen ASR ${selected.model_id} on ${selected.device}/${selected.compute_type} (chunk ${config.qwen_chunk_seconds}s)\n`);
	}
	const debugLog = beginLocalModelDebugLog({
		kind: 'asr-qwen',
		model: selected.model_id,
		provider: 'qwen-asr',
		requestId: session.requestId,
		route: '/v1/transcribe',
	});
	if (debugLog) {
		debugLog.writePrompt(JSON.stringify(request, null, 2));
		debugLog.writeJson('request', {
			...request,
			audio_bytes: audioBytes.length,
		});
	}
	const run = await runAsync(runtime.python, [QWEN_RUNNER_PATH], {
		cwd: tempDir,
			timeout: transcribeTimeoutMs(),
		input: JSON.stringify(request),
		env: selected.allow_download ? undefined : {
			HF_HUB_OFFLINE: '1',
			TRANSFORMERS_OFFLINE: '1',
		},
		onOutput: session.appendSessionOutput,
		signal: session.signal,
	});
	if (debugLog) {
		debugLog.writeOutput(run.stdout || '');
		debugLog.writeStdout(run.stdout || '');
		debugLog.writeStderr(run.stderr || '');
		debugLog.finish({
			status: run.status,
			signal: run.signal || '',
			error: run.error && (run.error.message || String(run.error)) || '',
			device: selected.device,
			compute_type: selected.compute_type,
		});
	}
	if (run.error || run.status !== 0) {
		return { success: false, category: 'asr_runtime', code: 'qwen_asr_transcribe_failed', message: 'Local Qwen ASR transcription failed.', details: { stdout: run.stdout, stderr: run.stderr, status: run.status, signal: run.signal, error: run.error && run.error.message, selected, debug_log_dir: debugLog && debugLog.dir || '' } };
	}
	let parsed;
	try {
		parsed = JSON.parse(String(run.stdout || '').trim());
	} catch (error) {
		return { success: false, category: 'output_detection', code: 'qwen_asr_invalid_output', message: 'Local Qwen ASR did not return valid JSON.', details: { stdout: run.stdout, stderr: run.stderr, debug_log_dir: debugLog && debugLog.dir || '' } };
	}
	const words = Array.isArray(parsed.words) ? parsed.words.filter((item) => item && item.word && Number.isFinite(Number(item.start)) && Number.isFinite(Number(item.end))).map((item) => ({
		word: String(item.word).trim(),
		start: Number(item.start),
		end: Number(item.end),
	})) : [];
	if (!words.length) {
		return { success: false, category: 'output_detection', code: 'asr_transcription_missing_timestamps', message: 'Local Qwen ASR transcription did not return explicit per-word start and end timing.', details: { stdout: run.stdout, stderr: run.stderr, debug_log_dir: debugLog && debugLog.dir || '' } };
	}
	return {
		success: true,
		response: {
			text: String(parsed.text || '').trim() || words.map((item) => item.word).join(' '),
			words,
			model: selected.model_id,
			duration_seconds: Number(payload.duration_seconds || parsed.duration || 0) || undefined,
			local_codex: true,
			provider_details: {
				asr_provider: 'qwen-asr',
				language: parsed.language || undefined,
				device: selected.device,
				compute_type: selected.compute_type,
				device_map: selected.device_map,
				cpu_offload: !!selected.cpu_offload,
				chunk_seconds: parsed.chunk_seconds || config.qwen_chunk_seconds,
				timestamp_warnings: Array.isArray(parsed.timestamp_warnings) ? parsed.timestamp_warnings : [],
				model_path: selected.model_path,
				aligner_model_path: selected.aligner_model_path,
				debug_log_dir: debugLog && debugLog.dir || undefined,
			},
		},
	};
	} finally {
		cleanupTempDir(tempDir);
	}
}

async function alignQwen(payload, audioBytes, selected, config, hardware, session = {}) {
	const referenceText = referenceTextFromPayload(payload);
	if (!referenceText) {
		return {
			success: false,
			category: 'validation',
			code: 'qwen_aligner_reference_text_missing',
			message: 'Local Qwen ForcedAligner requires reference_text, transcript, or lyrics in the transcription request.',
			details: { selected },
		};
	}
	if (selected.cuda_blocked_reason) {
		return {
			success: false,
			category: 'configuration',
			code: 'qwen_aligner_cuda_required',
			message: `Local Qwen ForcedAligner requires CUDA with enough free VRAM: ${selected.cuda_blocked_reason}.`,
			details: { selected, hardware },
		};
	}
	if (!selected.model_path) {
		return {
			success: false,
			category: 'configuration',
			code: 'qwen_aligner_model_missing',
			message: `Local Qwen ForcedAligner model ${selected.model_id} is not cached or configured. Allow ASR model downloads or set a local model path on the Local ASR page of the status page.`,
			details: { selected, hardware },
		};
	}
	const runtime = await ensureQwenRuntime(config, session, { installPackages: false });
	if (!runtime.success) {
		return runtime;
	}
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alorbach-qwen-align-'));
	try {
		const audioPath = path.join(tempDir, `audio.${audioExtensionForFormat(payload.audio_format)}`);
		fs.writeFileSync(audioPath, audioBytes);
	const request = {
		audio_path: audioPath,
		aligner_model: selected.model_path,
		reference_text: referenceText,
		allow_download: selected.allow_download,
		language: payload.language || payload.locale || '',
		compute_type: selected.compute_type,
		device_map: selected.device_map,
		gpu_free_mb: selected.gpu_free_mb,
		cpu_offload: selected.cpu_offload,
		mode: 'align',
	};
	if (typeof session.appendSessionOutput === 'function') {
		session.appendSessionOutput('stdout', `Local Qwen ForcedAligner ${selected.model_id} on ${selected.device}/${selected.compute_type}\n`);
	}
	const debugLog = beginLocalModelDebugLog({
		kind: 'asr-qwen-align',
		model: selected.model_id,
		provider: 'qwen-aligner',
		requestId: session.requestId,
		route: '/v1/transcribe',
	});
	if (debugLog) {
		debugLog.writePrompt(JSON.stringify(request, null, 2));
		debugLog.writeJson('request', {
			...request,
			audio_bytes: audioBytes.length,
		});
	}
	const run = await runAsync(runtime.python, [QWEN_RUNNER_PATH], {
		cwd: tempDir,
			timeout: transcribeTimeoutMs(),
		input: JSON.stringify(request),
		env: selected.allow_download ? undefined : {
			HF_HUB_OFFLINE: '1',
			TRANSFORMERS_OFFLINE: '1',
		},
		onOutput: session.appendSessionOutput,
		signal: session.signal,
	});
	if (debugLog) {
		debugLog.writeOutput(run.stdout || '');
		debugLog.writeStdout(run.stdout || '');
		debugLog.writeStderr(run.stderr || '');
		debugLog.finish({
			status: run.status,
			signal: run.signal || '',
			error: run.error && (run.error.message || String(run.error)) || '',
			device: selected.device,
			compute_type: selected.compute_type,
		});
	}
	if (run.error || run.status !== 0) {
		return { success: false, category: 'asr_runtime', code: 'qwen_aligner_failed', message: 'Local Qwen ForcedAligner alignment failed.', details: { stdout: run.stdout, stderr: run.stderr, status: run.status, signal: run.signal, error: run.error && run.error.message, selected, debug_log_dir: debugLog && debugLog.dir || '' } };
	}
	let parsed;
	try {
		parsed = JSON.parse(String(run.stdout || '').trim());
	} catch (error) {
		return { success: false, category: 'output_detection', code: 'qwen_aligner_invalid_output', message: 'Local Qwen ForcedAligner did not return valid JSON.', details: { stdout: run.stdout, stderr: run.stderr, debug_log_dir: debugLog && debugLog.dir || '' } };
	}
	const words = Array.isArray(parsed.words) ? parsed.words.filter((item) => item && item.word && Number.isFinite(Number(item.start)) && Number.isFinite(Number(item.end))).map((item) => ({
		word: String(item.word).trim(),
		start: Number(item.start),
		end: Number(item.end),
	})) : [];
	if (!words.length) {
		return { success: false, category: 'output_detection', code: 'asr_transcription_missing_timestamps', message: 'Local Qwen ForcedAligner did not return explicit per-word start and end timing.', details: { stdout: run.stdout, stderr: run.stderr, debug_log_dir: debugLog && debugLog.dir || '' } };
	}
	return {
		success: true,
		response: {
			text: String(parsed.text || '').trim() || referenceText,
			words,
			model: selected.model_id,
			duration_seconds: Number(payload.duration_seconds || parsed.duration || 0) || undefined,
			local_codex: true,
			provider_details: {
				asr_provider: 'qwen-aligner',
				language: parsed.language || undefined,
				device: selected.device,
				compute_type: selected.compute_type,
				device_map: selected.device_map,
				cpu_offload: !!selected.cpu_offload,
				model_path: selected.model_path,
				aligner_model_path: selected.model_path,
				reference_text_supplied: true,
				debug_log_dir: debugLog && debugLog.dir || undefined,
			},
		},
	};
	} finally {
		cleanupTempDir(tempDir);
	}
}

function models(options = {}) {
	const config = settings();
	if (legacySandbox.enabled()) return {
		success: true, models: modelIds(config),
		labels: Object.fromEntries(transcriptionModels(config).map((entry) => [fullModelId(entry.id), entry.label])),
		...legacySandbox.describe(config),
	};
	const hardware = runtimeForOptions(config, options);
	const migrated = legacySandbox.describeMigrated(config);
	const details = {};
	for (const entry of enabledModels(config)) {
		const id = fullModelId(entry.id);
		if (migrated[id]) {
			details[id] = migrated[id];
			continue;
		}
		const selected = selectModel(id, config, hardware);
		if (!selected.error) {
			details[selected.model_id] = {
				model_id: selected.model_id,
				label: selected.label,
				provider: selected.provider || 'faster-whisper',
				device: selected.device,
				compute_type: selected.compute_type,
				model_path: selected.model_path,
				aligner_model_path: selected.aligner_model_path || '',
				min_vram_mb: selected.min_vram_mb,
				preferred_device: selected.preferred_device,
				repo_id: selected.repo_id,
				aligner_repo_id: selected.aligner_repo_id || '',
				ready: !!selected.ready,
				allow_download: !!selected.allow_download,
				cuda_blocked_reason: selected.cuda_blocked_reason || '',
				device_map: selected.device_map || '',
				cpu_offload: !!selected.cpu_offload,
				incomplete_model_path: selected.incomplete_model_path || '',
				incomplete_model_missing_files: selected.incomplete_model_missing_files || [],
				incomplete_aligner_path: selected.incomplete_aligner_path || '',
				incomplete_aligner_missing_files: selected.incomplete_aligner_missing_files || [],
			};
		}
	}
	return {
		success: true,
		models: modelIds(config),
		labels: Object.fromEntries(transcriptionModels(config).map((entry) => [fullModelId(entry.id), entry.label])),
		model_details: details,
	};
}

function capabilities(options = {}) {
	const config = settings();
	if (legacySandbox.enabled()) {
		const modelPayload = models(options);
		return { enabled: true, ready: null, runtime_checked: false, runtime_cached: false,
			selected_device: 'cuda', selected_compute_type: null, models: modelPayload.models,
			...legacySandbox.describe(config) };
	}
	const hardware = runtimeForOptions(config, options);
	const migrated = legacySandbox.describeMigrated(config);
	const mixed = Object.keys(migrated).length > 0;
	const hostAuto = selectModel(MODEL_PREFIX, config, hardware);
	const auto = mixed ? selectModel(MODEL_PREFIX, config, hardware, migrated) : hostAuto;
	const modelPayload = models({ ...options, hardware });
	const runtimeChecked = hardware.checked !== false;
	const runtimeReady = runtimeChecked
		? (hostAuto.provider === 'qwen-asr' ? hardware.qwen_venv_exists && hardware.qwen_asr_installed && (hardware.qwen_torch_cuda || {}).available : hardware.venv_exists && hardware.faster_whisper_installed)
		: null;
	const hostReady = runtimeReady === null ? null : runtimeReady && !!hostAuto.ready;
	return {
		enabled: true,
		ready: auto.sandbox ? null : hostReady,
		runtime_checked: !auto.sandbox && runtimeChecked,
		runtime_cached: !auto.sandbox && !!hardware.cached,
		...(mixed ? { model_migration: true, host_ready: hostReady, host_runtime_checked: runtimeChecked, quarantined: legacySandbox.quarantined() } : {}),
		auto_model: auto.model_id || MODEL_PREFIX,
		selected_device: auto.error ? null : auto.device,
		selected_compute_type: auto.error ? null : auto.compute_type,
		models: modelPayload.models,
		model_details: modelPayload.model_details,
		settings: config,
		runtime: hardware,
		selected: auto.error ? null : auto,
	};
}

async function downloadHfSnapshot(pythonPath, repoId, run, emit) {
	emit('stdout', `Downloading ${repoId}\n`);
	const result = await run(pythonPath, ['-c', 'from huggingface_hub import snapshot_download; import sys; print(snapshot_download(sys.argv[1]))', repoId], { timeout: transcribeTimeoutMs(), onOutput: emit });
	if (result.error || result.status !== 0) {
		const stdout = String(result.stdout || '').trim();
		const stderr = String(result.stderr || '').trim();
		const error = result.error ? (result.error.message || String(result.error)) : '';
		return {
			success: false,
			category: 'configuration',
			code: 'asr_model_download_failed',
			message: `Could not download local audio model ${repoId}.`,
			details: {
				repo_id: repoId,
				status: result.status != null ? result.status : null,
				error,
				stdout: stdout.slice(-8000),
				stderr: stderr.slice(-8000),
				log: [stderr, stdout, error].filter(Boolean).join('\n').slice(-12000),
			},
		};
	}
	return { success: true, repo_id: repoId, path: String(result.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '' };
}

async function setup(options = {}) {
	const logChunks = [];
	const emit = (stream, text) => {
		if (text) logChunks.push(String(text));
		if (typeof options.onOutput === 'function') options.onOutput(stream, text);
	};
	const session = { appendSessionOutput: emit };
	const run = options.runAsync || runAsync;
	const installOptions = { installPackages: true, runAsync: run };
	const ensureWhisper = options.ensureRuntime || ((config, setupSession) => ensureRuntime(config, setupSession, installOptions));
	const ensureQwen = options.ensureQwenRuntime || ((config, setupSession) => ensureQwenRuntime(config, setupSession, installOptions));
	const config = { ...(options.settings || settings()), allow_package_install: true };
	const modelId = modelSlug(options.model_id || options.modelId || '');
	if (!modelId) {
		const runtime = String(options.runtime || '').trim();
		if (runtime === 'qwen' || runtime === 'qwen-asr') return ensureQwen(config, session);
		if (runtime === 'whisper' || runtime === 'faster-whisper') return ensureWhisper(config, session);
		return { success: false, category: 'validation', code: 'asr_setup_model_required', message: 'Choose a Local ASR model to install on the Local ASR page of the status page.' };
	}
	const model = (config.models || []).find((entry) => entry && entry.id === modelId);
	if (!model) return { success: false, category: 'validation', code: 'asr_model_unavailable', message: `Unknown Local ASR model: ${modelId}` };
	const provider = model.provider || 'faster-whisper';
	const runtime = provider === 'qwen-asr' || provider === 'qwen-aligner' ? await ensureQwen(config, session) : await ensureWhisper(config, session);
	if (!runtime.success) return runtime;
	const repos = provider === 'qwen-asr' || provider === 'qwen-aligner'
		? [model.repo_id, model.aligner_repo_id]
		: [model.repo_id, model.gpu_repo_id];
	const repoIds = [...new Set(repos.map((value) => String(value || '').trim()).filter(Boolean))];
	if (!repoIds.length) {
		const existing = resolveModelPath(model, '', false);
		if (!existing) {
			return {
				success: false,
				category: 'validation',
				code: 'asr_setup_repo_missing',
				message: 'Set a Hugging Face repository or local model path before installing this Local ASR model.',
			};
		}
		invalidateProbeCache();
		refreshProbeCache();
		return { success: true, model_id: fullModelId(model.id), label: model.label, provider, downloaded: [], details: { log: logChunks.join('').slice(-12000) } };
	}
	const downloaded = [];
	const qwenRequired = qwenRequiredFiles();
	for (const repoId of repoIds) {
		const result = await downloadHfSnapshot(runtime.python, repoId, run, emit);
		if (!result.success) return result;
		const required = (provider === 'qwen-asr' || provider === 'qwen-aligner') ? qwenRequired : [];
		const verified = verifySnapshotPath(result.path, required);
		if (!verified.valid) {
			const code = provider === 'qwen-asr' || provider === 'qwen-aligner' ? 'qwen_asr_model_incomplete' : 'asr_model_incomplete';
			return setupFailure(
				code,
				`Local ASR model cache is incomplete at ${verified.path}. Missing files: ${verified.missing_files.join(', ') || 'required files'}.`,
				{},
				{ repo_id: repoId, path: verified.path, missing_files: verified.missing_files },
			);
		}
		downloaded.push({ ...result, path: verified.path });
	}
	const savedConfig = persistModelSnapshotPaths(config, modelId, downloaded);
	invalidateProbeCache();
	refreshProbeCache(savedConfig);
	return {
		success: true,
		model_id: fullModelId(model.id),
		label: model.label,
		provider,
		downloaded,
		settings: savedConfig,
		details: { log: logChunks.join('').slice(-12000), python: runtime.python },
	};
}

function publicSettings(options = {}) {
	return {
		success: true,
		settings: settings(),
		capabilities: capabilities(options),
	};
}

module.exports = {
	MODEL_PREFIX,
	DEFAULT_MODELS,
	capabilities,
	defaultSettings,
	discoverPython,
	discoverQwenPython,
	enabledModels,
	transcriptionModels,
	ensureRuntime,
	ensureQwenRuntime,
	ensureQwenTorchCuda,
	fullModelId,
	modelIds,
	modelSlug,
	models,
	normalizeSettings,
	probe,
	cachedProbe,
	invalidateProbeCache,
	lightRuntime,
	publicSettings,
	resolveModelPath,
	runnerPath,
	saveSettings,
	selectModel,
	settings,
	setup,
	transcribe,
	cudaRuntimeDirs,
	cudaRuntimeInfo,
	torchCudaInfo,
	qwenVenvPythonPath,
	venvPythonPath,
};

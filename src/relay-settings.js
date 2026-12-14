'use strict';

const security = require('./security');
const { expandWindowsEnvironmentVariables } = require('./local-cli');
const { normalizeTokenDefault, normalizeTokenDefaults } = require('./token-policy');

const DEFAULTS = {
	chat: 'model-relay:codex:auto',
	images: 'model-relay:codex:image',
	videos: 'model-relay:xai:imagine-video',
	transcribe: 'model-relay:local-asr:auto',
	'media.analyze': 'model-relay:codex:auto',
	'music.analyze': 'model-relay:music-analysis:core',
};

const CLI_PATH_KEYS = [
	'codex-cli',
	'grok-cli',
	'antigravity-cli',
	'cursor-cli',
	'cli-process',
];

const TIMEOUT_SPECS = {
	codex_chat_ms: { env: 'ALORBACH_CODEX_CHAT_TIMEOUT_MS', fallback: 600000 },
	codex_image_ms: { env: 'ALORBACH_CODEX_IMAGE_TIMEOUT_MS', fallback: 1800000 },
	codex_status_ms: { env: 'ALORBACH_CODEX_STATUS_TIMEOUT_MS', fallback: 15000 },
	grok_media_ms: { env: 'AI_MODEL_RELAY_GROK_MEDIA_TIMEOUT_MS', fallback: 450000 },
	named_cli_chat_ms: { env: '', fallback: 600000 },
	antigravity_chat_ms: { env: 'AI_MODEL_RELAY_ANTIGRAVITY_CHAT_TIMEOUT_MS', fallback: 600000 },
	antigravity_image_ms: { env: 'AI_MODEL_RELAY_ANTIGRAVITY_IMAGE_TIMEOUT_MS', fallback: 1800000 },
	antigravity_media_ms: { env: 'AI_MODEL_RELAY_ANTIGRAVITY_MEDIA_TIMEOUT_MS', fallback: 600000 },
	cli_process_ms: { env: 'AI_MODEL_RELAY_CLI_TIMEOUT_MS', fallback: 600000 },
	cli_probe_ms: { env: 'AI_MODEL_RELAY_CLI_PROBE_TIMEOUT_MS', fallback: 10000 },
	provider_fetch_ms: { env: 'AI_MODEL_RELAY_PROVIDER_FETCH_TIMEOUT_MS', fallback: 60000 },
	anthropic_chat_ms: { env: 'AI_MODEL_RELAY_ANTHROPIC_CHAT_TIMEOUT_MS', fallback: 600000 },
	openai_image_ms: { env: 'AI_MODEL_RELAY_OPENAI_IMAGE_TIMEOUT_MS', fallback: 900000 },
	xai_poll_timeout_ms: { env: 'ALORBACH_VIDEO_POLL_TIMEOUT_MS', fallback: 600000 },
	xai_poll_interval_ms: { env: 'ALORBACH_VIDEO_POLL_INTERVAL_MS', fallback: 3000 },
};

const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MAX_CONCURRENT_JOBS = 32;
const BLENDER_STORAGE_DEFAULTS = { max_total_bytes: 50 * 1024 ** 3, retention_ms: 24 * 60 * 60 * 1000 };
const BLENDER_STORAGE_BOUNDS = {
	max_total_bytes: { min: 1024 ** 3, max: 4096 * 1024 ** 3, step: 1024 ** 3 },
	retention_ms: { min: 3600000, max: 30 * 24 * 3600000, step: 3600000 },
};

const BLENDER_BOUNDS = {
	timeout_ms: { min: 1000, max: 86400000, step: 1000 },
	max_frames: { min: 1, max: 3600, step: 1 },
	max_input_bytes: { min: 1024 ** 2, max: 8 * 1024 ** 3, step: 1024 ** 2 },
	max_output_bytes: { min: 1024 ** 2, max: 40 * 1024 ** 3, step: 1024 ** 2 },
	memory_bytes: { min: 5 * 1024 ** 3, max: 16 * 1024 ** 3, step: 1024 ** 3 },
	cpu_threads: { min: 1, max: 32, step: 1 },
	cpu_limit: { min: 0.25, max: 8, step: 0.25 },
	cpu_shares: { min: 2, max: 1024, step: 1 },
	nice: { min: 0, max: 19, step: 1 },
	gpu_frame_pause_ms: { min: 0, max: 10000, step: 1 },
};
const BLENDER_PROFILES = {
	quiet: { label: 'Schonend', limits: { timeout_ms: 3600000, max_frames: 300, cpu_threads: 1, cpu_limit: 1, cpu_shares: 64, nice: 15, gpu_frame_pause_ms: 500 } },
	balanced: { label: 'Ausgewogen', limits: { timeout_ms: 1800000, max_frames: 300, cpu_threads: 2, cpu_limit: 2, cpu_shares: 128, nice: 10, gpu_frame_pause_ms: 100 } },
	large: { label: 'Lange Laufzeit', limits: { timeout_ms: 86400000, max_frames: 300, cpu_threads: 2, cpu_limit: 2, cpu_shares: 128, nice: 10, gpu_frame_pause_ms: 100 } },
};
// Speed presets are independent of the existing resource profiles and change only
// these three limits; in particular, CPU scheduling priority remains unchanged.
const BLENDER_PERFORMANCE_PRESETS = {
	quiet: { label: 'Quiet', limits: { cpu_threads: 1, cpu_limit: 1, gpu_frame_pause_ms: 500 } },
	balanced: { label: 'Balanced', limits: { cpu_threads: 2, cpu_limit: 2, gpu_frame_pause_ms: 100 } },
	fast: { label: 'Fast', limits: { cpu_threads: 4, cpu_limit: 4, gpu_frame_pause_ms: 0 } },
	maximum: { label: 'Maximum', limits: { cpu_threads: 8, cpu_limit: 8, gpu_frame_pause_ms: 0 } },
};
for (const profile of Object.values(BLENDER_PROFILES)) Object.assign(profile.limits, {
	max_input_bytes: 256 * 1024 ** 2, max_output_bytes: 3 * 1024 ** 3, memory_bytes: 5 * 1024 ** 3,
});
Object.assign(BLENDER_PROFILES.large.limits, { max_frames: 3600, max_input_bytes: 8 * 1024 ** 3, max_output_bytes: 40 * 1024 ** 3, memory_bytes: 16 * 1024 ** 3 });
const BLENDER_TECHNICAL_LIMITS = {
	max_input_bytes: 8 * 1024 ** 3, max_output_bytes: 40 * 1024 ** 3,
	max_mp4_bytes: 512 * 1024 ** 2, max_frames: 3600, max_dimension: 3840, max_pixels: 8294400,
	max_disk_bytes_per_job: 50 * 1024 ** 3,
	artifact_store_max_total_bytes: 50 * 1024 ** 3,
	artifact_store_max_owner_bytes: 50 * 1024 ** 3,
	upload_and_artifact_quotas_shared: true,
	container_memory_bytes: 16 * 1024 ** 3, container_tmpfs_input_bytes: 8.5 * 1024 ** 3,
	container_tmpfs_output_bytes: 768 * 1024 ** 2,
	multi_gb_scene_supported: true, disk_workspace_limit_configurable: true,
};
function invalidBlender(field) {
	throw Object.assign(new Error('Invalid Blender setting: ' + field), { code: 'invalid_settings', field: 'blender.' + field });
}
function validateBlender(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) invalidBlender('');
	for (const key of Object.keys(value)) if (!['profile', 'limits', 'storage'].includes(key)) invalidBlender(key);
	if (value.storage !== undefined) {
		if (!value.storage || typeof value.storage !== 'object' || Array.isArray(value.storage)) invalidBlender('storage');
		for (const [key, number] of Object.entries(value.storage)) {
			const bound = BLENDER_STORAGE_BOUNDS[key];
			if (!bound || !Number.isSafeInteger(number) || number < bound.min || number > bound.max || number % bound.step) invalidBlender('storage.' + key);
		}
	}
	if (value.profile !== undefined && !['quiet', 'balanced', 'large', 'custom'].includes(value.profile)) invalidBlender('profile');
	if (value.limits !== undefined) {
		if (!value.limits || typeof value.limits !== 'object' || Array.isArray(value.limits)) invalidBlender('limits');
		for (const [key, number] of Object.entries(value.limits)) {
			const bound = BLENDER_BOUNDS[key];
			if (!bound || typeof number !== 'number' || !Number.isFinite(number) || number < bound.min || number > bound.max || !Number.isInteger(number / bound.step)) invalidBlender('limits.' + key);
		}
	}
}
function normalizeBlender(value, previous) {
	let prior = { profile: 'balanced', limits: { ...BLENDER_PROFILES.balanced.limits }, storage: { ...BLENDER_STORAGE_DEFAULTS } };
	if (previous) {
		try { validateBlender(previous); prior = normalizeBlender(previous); } catch { /* Invalid stored records use safe defaults. */ }
	}
	if (value === undefined) return prior;
	validateBlender(value);
	const selected = value.profile || prior.profile;
	const base = value.profile && BLENDER_PROFILES[value.profile] ? BLENDER_PROFILES[value.profile].limits : prior.limits;
	const limits = { ...base, ...(value.limits || {}) };
	if (limits.memory_bytes < limits.max_input_bytes + 4 * 1024 ** 3) invalidBlender('limits.memory_bytes');
	const profile = BLENDER_PROFILES[selected] && Object.keys(limits).every(key => limits[key] === BLENDER_PROFILES[selected].limits[key]) ? selected : 'custom';
	return { profile, limits, storage: { ...prior.storage, ...(value.storage || {}) } };
}
function blenderEffectiveTimeout(timeoutMs, cap) {
	const configured = cap !== undefined;
	const valid = !configured || (Number.isSafeInteger(cap) && cap >= 1 && cap <= 86400000);
	return { timeout_ms: valid ? Math.min(timeoutMs, configured ? cap : 86400000) : null,
		timeout_cap_ms: configured && Number.isFinite(cap) ? cap : null, timeout_cap_configured: configured, timeout_cap_valid: valid };
}

// OpenAI shut down Sora 2 and the Videos API on 24 Sep 2026, so a stored OpenAI Videos default falls back.
const REMOVED_DEFAULT_PATTERN = /^(model-relay:openai-videos:|openai-video:)/i;

function normalizeDefaults(value = {}) {
	const source = value && typeof value === 'object' ? value : {};
	const normalized = {};
	for (const jobType of Object.keys(DEFAULTS)) {
		const selected = String(source[jobType] || '').trim();
		normalized[jobType] = selected && !REMOVED_DEFAULT_PATTERN.test(selected) ? selected : DEFAULTS[jobType];
	}
	return normalized;
}

function normalizeCliPaths(value = {}) {
	const source = value && typeof value === 'object' ? value : {};
	const paths = {};
	for (const key of CLI_PATH_KEYS) {
		const candidate = source[key];
		paths[key] = typeof candidate === 'string' ? candidate.trim().slice(0, 32767) : '';
	}
	return paths;
}

function normalizeSavedTokenDefaults(value, previous = {}) {
	const source = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
	const prior = normalizeTokenDefaults(previous);
	const normalized = {};
	if (!source) {
		for (const jobType of ['chat', 'media.analyze']) {
			if (prior[jobType]) normalized[jobType] = prior[jobType];
		}
		return normalized;
	}
	for (const jobType of ['chat', 'media.analyze']) {
		if (!Object.prototype.hasOwnProperty.call(source, jobType)) {
			if (prior[jobType]) normalized[jobType] = prior[jobType];
			continue;
		}
		const candidate = source[jobType];
		if (typeof candidate === 'string' && candidate.trim() === '') {
			continue;
		}
		const parsed = normalizeTokenDefault(candidate);
		if (parsed || prior[jobType]) normalized[jobType] = parsed || prior[jobType];
	}
	return normalized;
}

function optionalPositiveInt(value, previous = '', max = MAX_TIMEOUT_MS) {
	if (value === undefined) return previous === undefined || previous === null ? '' : previous;
	if (value === '' || value === null) return '';
	const parsed = Number.parseInt(String(value), 10);
	if (!Number.isFinite(parsed) || parsed <= 0) return previous || '';
	return Math.min(parsed, max);
}

function optionalString(value, previous = '', maxLength = 32767) {
	if (value === undefined) return previous || '';
	if (typeof value !== 'string') return previous || '';
	return value.trim().slice(0, maxLength);
}

function normalizeCodexImageTool(value) {
	return String(value || '').trim() === 'generations' ? 'generations' : 'image_gen';
}

function nextSecret(group, previousGroup) {
	const next = group && typeof group === 'object' ? group : {};
	const previous = previousGroup && typeof previousGroup === 'object' ? previousGroup : {};
	if (next.clear_api_key === true) return '';
	const incoming = typeof next.api_key === 'string' ? next.api_key.trim() : '';
	if (!incoming) return String(previous.api_key || '');
	return incoming.slice(0, 8192);
}

function nextNamedSecret(group, previousGroup, field) {
	const next = group && typeof group === 'object' ? group : {};
	const previous = previousGroup && typeof previousGroup === 'object' ? previousGroup : {};
	if (next[`clear_${field}`] === true) return '';
	const incoming = typeof next[field] === 'string' ? next[field].trim() : '';
	if (!incoming) return String(previous[field] || '');
	return incoming.slice(0, 8192);
}

function optionalUsdAmount(value, previous = '') {
	if (value === undefined) return previous === undefined || previous === null ? '' : String(previous);
	if (value === '' || value === null) return '';
	const text = String(value).trim();
	const parsed = /^\d+([.,]\d{1,2})?$/.test(text) ? Number.parseFloat(text.replace(',', '.')) : NaN;
	if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100000000) return previous === undefined || previous === null ? '' : String(previous);
	return String(Math.round(parsed * 100) / 100);
}

const USD_INPUT_PATTERN = /^\d+([.,]\d{1,2})?$/;
const ANTHROPIC_USD_FIELDS = [
	{ key: 'monthly_limit_usd', message: 'Monthly spend limit must be a dollar amount like 500 or 500.25 (max 100,000,000).' },
	{ key: 'credit_balance_usd', message: 'Credit balance must be a dollar amount like 500 or 500.25 (max 100,000,000).' },
];

function validateSettings(next = {}) {
	if (Object.prototype.hasOwnProperty.call(next, 'blender')) validateBlender(next.blender);
	const providers = next && typeof next === 'object' && next.providers && typeof next.providers === 'object' ? next.providers : null;
	const anthropic = providers && providers.anthropic && typeof providers.anthropic === 'object' ? providers.anthropic : null;
	if (!anthropic) return;
	for (const field of ANTHROPIC_USD_FIELDS) {
		const value = anthropic[field.key];
		if (value === undefined || value === null) continue;
		const text = String(value).trim();
		if (!text) continue;
		const parsed = USD_INPUT_PATTERN.test(text) ? Number.parseFloat(text.replace(',', '.')) : NaN;
		if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100000000) {
			const error = new Error(field.message);
			error.code = 'invalid_settings';
			error.field = 'providers.anthropic.' + field.key;
			throw error;
		}
	}
}

function normalizeAnthropic(source = {}, prior = {}, now = () => new Date()) {
	const balance = optionalUsdAmount(source.credit_balance_usd, prior.credit_balance_usd);
	const priorBalance = prior.credit_balance_usd === undefined || prior.credit_balance_usd === null ? '' : String(prior.credit_balance_usd);
	const validDate = (value) => typeof value === 'string' && value && Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value)).toISOString() : '';
	const priorAsOf = validDate(prior.credit_balance_as_of);
	const sourceAsOf = validDate(source.credit_balance_as_of);
	let asOf = '';
	if (balance && source.credit_balance_rebaseline === true) asOf = now().toISOString();
	else if (balance && balance === priorBalance && priorAsOf) asOf = priorAsOf;
	// Stored records carry their own timestamp; UI saves never send one, so a new balance is stamped now.
	else if (balance && sourceAsOf && optionalUsdAmount(source.credit_balance_usd, '') === balance) asOf = sourceAsOf;
	else if (balance) asOf = now().toISOString();
	return {
		api_key: nextSecret(source, prior),
		admin_api_key: nextNamedSecret(source, prior, 'admin_api_key'),
		base_url: optionalString(source.base_url, prior.base_url),
		models: optionalString(source.models, prior.models),
		monthly_limit_usd: optionalUsdAmount(source.monthly_limit_usd, prior.monthly_limit_usd),
		credit_balance_usd: balance,
		credit_balance_as_of: asOf,
	};
}

function normalizeRuntime(value = {}, previous = {}) {
	const source = value && typeof value === 'object' ? value : {};
	const prior = previous && typeof previous === 'object' ? previous : {};
	const timeoutSource = source.timeouts && typeof source.timeouts === 'object' ? source.timeouts : {};
	const priorTimeouts = prior.timeouts && typeof prior.timeouts === 'object' ? prior.timeouts : {};
	const timeouts = {};
	for (const key of Object.keys(TIMEOUT_SPECS)) {
		timeouts[key] = optionalPositiveInt(
			Object.prototype.hasOwnProperty.call(timeoutSource, key) ? timeoutSource[key] : undefined,
			priorTimeouts[key] || '',
		);
	}
	return {
		max_concurrent_jobs: optionalPositiveInt(
			Object.prototype.hasOwnProperty.call(source, 'max_concurrent_jobs') ? source.max_concurrent_jobs : undefined,
			prior.max_concurrent_jobs || '',
			MAX_CONCURRENT_JOBS,
		),
		timeouts,
	};
}

function normalizeProviders(value = {}, previous = {}) {
	const source = value && typeof value === 'object' ? value : {};
	const prior = previous && typeof previous === 'object' ? previous : {};
	const xai = source.xai && typeof source.xai === 'object' ? source.xai : {};
	const priorXai = prior.xai && typeof prior.xai === 'object' ? prior.xai : {};
	const openai = source.openai && typeof source.openai === 'object' ? source.openai : {};
	const priorOpenai = prior.openai && typeof prior.openai === 'object' ? prior.openai : {};
	const apiKeyChat = source.api_key_chat && typeof source.api_key_chat === 'object' ? source.api_key_chat : {};
	const priorApiKeyChat = prior.api_key_chat && typeof prior.api_key_chat === 'object' ? prior.api_key_chat : {};
	const cliProcess = source.cli_process && typeof source.cli_process === 'object' ? source.cli_process : {};
	const priorCli = prior.cli_process && typeof prior.cli_process === 'object' ? prior.cli_process : {};
	const grok = source.grok && typeof source.grok === 'object' ? source.grok : {};
	const priorGrok = prior.grok && typeof prior.grok === 'object' ? prior.grok : {};
	const antigravity = source.antigravity && typeof source.antigravity === 'object' ? source.antigravity : {};
	const priorAntigravity = prior.antigravity && typeof prior.antigravity === 'object' ? prior.antigravity : {};
	const anthropic = source.anthropic && typeof source.anthropic === 'object' ? source.anthropic : {};
	const priorAnthropic = prior.anthropic && typeof prior.anthropic === 'object' ? prior.anthropic : {};
	return {
		anthropic: normalizeAnthropic(anthropic, priorAnthropic),
		xai: {
			api_key: nextSecret(xai, priorXai),
			base_url: optionalString(xai.base_url, priorXai.base_url),
			models: optionalString(xai.models, priorXai.models),
		},
		openai: {
			api_key: nextSecret(openai, priorOpenai),
			base_url: optionalString(openai.base_url, priorOpenai.base_url),
		},
		api_key_chat: {
			api_key: nextSecret(apiKeyChat, priorApiKeyChat),
			base_url: optionalString(apiKeyChat.base_url, priorApiKeyChat.base_url),
			provider_id: optionalString(apiKeyChat.provider_id, priorApiKeyChat.provider_id, 128),
			model: optionalString(apiKeyChat.model, priorApiKeyChat.model, 256),
		},
		cli_process: {
			args: optionalString(cliProcess.args, priorCli.args),
		},
		grok: {
			imagine_skill: optionalString(grok.imagine_skill, priorGrok.imagine_skill),
		},
		antigravity: {
			state_dir: optionalString(antigravity.state_dir, priorAntigravity.state_dir),
		},
	};
}

function emptyRuntime() {
	return normalizeRuntime({}, {});
}

function emptyProviders() {
	return normalizeProviders({}, {});
}

function storedRelay() {
	const state = security.readState();
	return state.relay && typeof state.relay === 'object' ? state.relay : {};
}

function settings() {
	const relay = storedRelay();
	const providers = normalizeProviders(relay.providers, emptyProviders());
	return {
		defaults: normalizeDefaults(relay.defaults),
		cli_paths: normalizeCliPaths(relay.cli_paths),
		token_defaults: normalizeTokenDefaults(relay.token_defaults),
		runtime: normalizeRuntime(relay.runtime, emptyRuntime()),
		blender: normalizeBlender(undefined, relay.blender),
		providers,
		codex_image_tool: normalizeCodexImageTool(relay.codex_image_tool),
	};
}

function maskSecret(value) {
	const text = String(value || '');
	if (!text) return { configured: false, suffix: '' };
	return { configured: true, suffix: text.slice(-4) };
}

function publicProviders(providers) {
	const source = providers && typeof providers === 'object' ? providers : emptyProviders();
	const anthropic = source.anthropic || {};
	return {
		anthropic: {
			api_key: maskSecret(anthropic.api_key),
			admin_api_key: maskSecret(anthropic.admin_api_key),
			base_url: anthropic.base_url || '',
			models: anthropic.models || '',
			monthly_limit_usd: anthropic.monthly_limit_usd || '',
			credit_balance_usd: anthropic.credit_balance_usd || '',
			credit_balance_as_of: anthropic.credit_balance_as_of || '',
		},
		xai: {
			api_key: maskSecret(source.xai && source.xai.api_key),
			base_url: source.xai && source.xai.base_url || '',
			models: source.xai && source.xai.models || '',
		},
		openai: {
			api_key: maskSecret(source.openai && source.openai.api_key),
			base_url: source.openai && source.openai.base_url || '',
		},
		api_key_chat: {
			api_key: maskSecret(source.api_key_chat && source.api_key_chat.api_key),
			base_url: source.api_key_chat && source.api_key_chat.base_url || '',
			provider_id: source.api_key_chat && source.api_key_chat.provider_id || '',
			model: source.api_key_chat && source.api_key_chat.model || '',
		},
		cli_process: {
			args: source.cli_process && source.cli_process.args || '',
		},
		grok: {
			imagine_skill: source.grok && source.grok.imagine_skill || '',
		},
		antigravity: {
			state_dir: source.antigravity && source.antigravity.state_dir || '',
		},
	};
}

function publicSettings() {
	const stored = settings();
	return {
		defaults: stored.defaults,
		cli_paths: stored.cli_paths,
		token_defaults: stored.token_defaults,
		runtime: stored.runtime,
		blender: stored.blender,
		blender_effective: blenderEffectiveTimeout(stored.blender.limits.timeout_ms,
			process.env.AI_MODEL_RELAY_BLENDER_STREAM_TIMEOUT_MS === undefined ? undefined : Number(process.env.AI_MODEL_RELAY_BLENDER_STREAM_TIMEOUT_MS)),
		blender_profiles: JSON.parse(JSON.stringify(BLENDER_PROFILES)),
		blender_performance_presets: JSON.parse(JSON.stringify(BLENDER_PERFORMANCE_PRESETS)),
		blender_bounds: JSON.parse(JSON.stringify(BLENDER_BOUNDS)),
		blender_storage_bounds: JSON.parse(JSON.stringify(BLENDER_STORAGE_BOUNDS)),
		blender_technical_limits: { ...BLENDER_TECHNICAL_LIMITS },
		providers: publicProviders(stored.providers),
		codex_image_tool: stored.codex_image_tool,
	};
}

function clampConcurrent(value) {
	const parsed = Number.parseInt(String(value || ''), 10);
	return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, MAX_CONCURRENT_JOBS) : 2;
}

function resolvedNumber(stored, envName, fallback) {
	const fromSettings = Number.parseInt(String(stored || ''), 10);
	if (Number.isFinite(fromSettings) && fromSettings > 0) return fromSettings;
	if (envName) {
		const fromEnv = Number.parseInt(String(process.env[envName] || ''), 10);
		if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
	}
	return fallback;
}

function resolvedString(stored, envNames, fallback = '') {
	if (stored && String(stored).trim()) return String(stored).trim();
	for (const name of Array.isArray(envNames) ? envNames : [envNames]) {
		if (name && process.env[name] && String(process.env[name]).trim()) return String(process.env[name]).trim();
	}
	return fallback;
}

function resolvedTimeout(key, storedRuntime) {
	const spec = TIMEOUT_SPECS[key] || { env: '', fallback: 0 };
	const stored = storedRuntime && storedRuntime.timeouts ? storedRuntime.timeouts[key] : '';
	return resolvedNumber(stored, spec.env, spec.fallback);
}

function resolvedXaiApiKey(providers) {
	const source = providers || (storedRelay().providers || {});
	const stored = source.xai && source.xai.api_key;
	return resolvedString(stored, ['XAI_API_KEY', 'AI_MODEL_RELAY_XAI_API_KEY']);
}

function resolved() {
	const stored = settings();
	const timeouts = {};
	for (const key of Object.keys(TIMEOUT_SPECS)) {
		timeouts[key] = resolvedTimeout(key, stored.runtime);
	}
	return {
		codex_image_tool: stored.codex_image_tool,
		runtime: {
			max_concurrent_jobs: stored.runtime.max_concurrent_jobs
				? clampConcurrent(stored.runtime.max_concurrent_jobs)
				: clampConcurrent(process.env.ALORBACH_CODEX_MAX_CONCURRENT_JOBS || 2),
			timeouts,
		},
		providers: {
			anthropic: {
				api_key: resolvedString(stored.providers.anthropic.api_key, ['ANTHROPIC_API_KEY', 'AI_MODEL_RELAY_ANTHROPIC_API_KEY']),
				admin_api_key: resolvedString(stored.providers.anthropic.admin_api_key, ['ANTHROPIC_ADMIN_KEY', 'AI_MODEL_RELAY_ANTHROPIC_ADMIN_KEY']),
				base_url: resolvedString(stored.providers.anthropic.base_url, ['ANTHROPIC_BASE_URL', 'AI_MODEL_RELAY_ANTHROPIC_BASE_URL'], 'https://api.anthropic.com'),
				models: resolvedString(stored.providers.anthropic.models, ['AI_MODEL_RELAY_ANTHROPIC_MODELS']),
				monthly_limit_usd: stored.providers.anthropic.monthly_limit_usd,
				credit_balance_usd: stored.providers.anthropic.credit_balance_usd,
				credit_balance_as_of: stored.providers.anthropic.credit_balance_as_of,
			},
			xai: {
				api_key: resolvedXaiApiKey(stored.providers),
				base_url: resolvedString(stored.providers.xai.base_url, ['XAI_BASE_URL', 'AI_MODEL_RELAY_XAI_BASE_URL'], 'https://api.x.ai/v1'),
				models: resolvedString(stored.providers.xai.models, ['AI_MODEL_RELAY_XAI_MODELS']),
			},
			openai: {
				api_key: resolvedString(stored.providers.openai.api_key, ['OPENAI_API_KEY', 'AI_MODEL_RELAY_OPENAI_API_KEY']),
				base_url: resolvedString(stored.providers.openai.base_url, ['OPENAI_BASE_URL', 'AI_MODEL_RELAY_OPENAI_BASE_URL'], 'https://api.openai.com/v1'),
			},
			api_key_chat: {
				api_key: resolvedString(stored.providers.api_key_chat.api_key, ['AI_MODEL_RELAY_CHAT_API_KEY']),
				base_url: resolvedString(stored.providers.api_key_chat.base_url, ['AI_MODEL_RELAY_CHAT_BASE_URL']),
				provider_id: resolvedString(stored.providers.api_key_chat.provider_id, ['AI_MODEL_RELAY_CHAT_PROVIDER_ID'], 'api-key-chat'),
				model: resolvedString(stored.providers.api_key_chat.model, ['AI_MODEL_RELAY_CHAT_MODEL'], 'default'),
			},
			cli_process: {
				args: resolvedString(stored.providers.cli_process.args, ['AI_MODEL_RELAY_CLI_ARGS']),
			},
			grok: {
				imagine_skill: resolvedString(stored.providers.grok.imagine_skill, ['AI_MODEL_RELAY_GROK_IMAGINE_SKILL']),
			},
			antigravity: {
				state_dir: resolvedString(stored.providers.antigravity.state_dir, ['AI_MODEL_RELAY_ANTIGRAVITY_STATE_DIR']),
			},
		},
	};
}

function driverOptions() {
	const values = resolved();
	const timeouts = values.runtime.timeouts;
	return {
		fetchTimeoutMs: timeouts.provider_fetch_ms,
		grok: {
			timeoutMs: timeouts.named_cli_chat_ms,
			probeTimeoutMs: timeouts.cli_probe_ms,
			mediaTimeoutMs: timeouts.grok_media_ms,
			imagineSkillPath: expandWindowsEnvironmentVariables(values.providers.grok.imagine_skill),
		},
		cursor: {
			timeoutMs: timeouts.named_cli_chat_ms,
			probeTimeoutMs: timeouts.cli_probe_ms,
		},
		antigravity: {
			stateRoot: expandWindowsEnvironmentVariables(values.providers.antigravity.state_dir),
			chatTimeoutMs: timeouts.antigravity_chat_ms,
			imageTimeoutMs: timeouts.antigravity_image_ms,
			mediaTimeoutMs: timeouts.antigravity_media_ms,
			probeTimeoutMs: timeouts.cli_probe_ms,
			timeoutMs: timeouts.antigravity_chat_ms,
		},
		xai: {
			apiKey: values.providers.xai.api_key,
			baseUrl: values.providers.xai.base_url,
			models: values.providers.xai.models,
			pollTimeoutMs: timeouts.xai_poll_timeout_ms,
			pollIntervalMs: timeouts.xai_poll_interval_ms,
			fetchTimeoutMs: timeouts.provider_fetch_ms,
		},
		openai: {
			apiKey: values.providers.openai.api_key,
			baseUrl: values.providers.openai.base_url,
			imageTimeoutMs: timeouts.openai_image_ms,
		},
		anthropic: {
			apiKey: values.providers.anthropic.api_key,
			baseUrl: values.providers.anthropic.base_url,
			models: values.providers.anthropic.models,
			chatTimeoutMs: timeouts.anthropic_chat_ms,
		},
		apiKeyChat: {
			apiKey: values.providers.api_key_chat.api_key,
			baseUrl: values.providers.api_key_chat.base_url,
			providerId: values.providers.api_key_chat.provider_id,
			model: values.providers.api_key_chat.model,
			fetchTimeoutMs: timeouts.provider_fetch_ms,
		},
		cli: {
			args: values.providers.cli_process.args,
			timeoutMs: timeouts.cli_process_ms,
		},
	};
}

function saveSettings(next = {}) {
	validateSettings(next);
	security.updateState((state) => {
		const relay = state.relay && typeof state.relay === 'object' ? state.relay : {};
		const hasCliPaths = Object.prototype.hasOwnProperty.call(next, 'cli_paths');
		const hasDefaults = Object.prototype.hasOwnProperty.call(next, 'defaults');
		const hasTokenDefaults = Object.prototype.hasOwnProperty.call(next, 'token_defaults');
		const hasRuntime = Object.prototype.hasOwnProperty.call(next, 'runtime');
		const hasProviders = Object.prototype.hasOwnProperty.call(next, 'providers');
		const hasCodexImageTool = Object.prototype.hasOwnProperty.call(next, 'codex_image_tool');
		const hasBlender = Object.prototype.hasOwnProperty.call(next, 'blender');
		const keepExisting = hasCliPaths || hasTokenDefaults || hasRuntime || hasProviders || hasCodexImageTool || hasBlender;
		const defaultsSource = hasDefaults
			? next.defaults
			: (keepExisting ? relay.defaults : next);
		const tokenDefaultsSource = hasTokenDefaults ? next.token_defaults : relay.token_defaults;
		// A client-supplied credit_balance_as_of is never trusted; only stored records (re-normalized below) carry one.
		let incomingProviders = next.providers;
		if (hasProviders && incomingProviders && typeof incomingProviders === 'object' && incomingProviders.anthropic && typeof incomingProviders.anthropic === 'object') {
			const anthropicIncoming = { ...incomingProviders.anthropic };
			delete anthropicIncoming.credit_balance_as_of;
			incomingProviders = { ...incomingProviders, anthropic: anthropicIncoming };
		}
		const providers = hasProviders
			? normalizeProviders(incomingProviders, relay.providers)
			: normalizeProviders(relay.providers, emptyProviders());
		state.relay = {
			...relay,
			defaults: normalizeDefaults(defaultsSource),
			cli_paths: hasCliPaths
				? normalizeCliPaths(next.cli_paths)
				: normalizeCliPaths(relay.cli_paths),
			token_defaults: normalizeSavedTokenDefaults(tokenDefaultsSource, relay.token_defaults),
			runtime: hasRuntime
				? normalizeRuntime(next.runtime, relay.runtime)
				: normalizeRuntime(relay.runtime, emptyRuntime()),
			providers,
			blender: normalizeBlender(hasBlender ? next.blender : undefined, relay.blender),
			codex_image_tool: normalizeCodexImageTool(hasCodexImageTool ? next.codex_image_tool : relay.codex_image_tool),
		};
		return state;
	});
	return settings();
}

module.exports = {
	BLENDER_BOUNDS,
	BLENDER_STORAGE_DEFAULTS,
	BLENDER_STORAGE_BOUNDS,
	BLENDER_PROFILES,
	BLENDER_PERFORMANCE_PRESETS,
	BLENDER_TECHNICAL_LIMITS,
	normalizeBlender,
	blenderEffectiveTimeout,
	CLI_PATH_KEYS,
	DEFAULTS,
	TIMEOUT_SPECS,
	driverOptions,
	maskSecret,
	normalizeCliPaths,
	normalizeAnthropic,
	normalizeCodexImageTool,
	normalizeDefaults,
	normalizeProviders,
	normalizeRuntime,
	normalizeSavedTokenDefaults,
	normalizeTokenDefaults,
	publicSettings,
	resolved,
	saveSettings,
	settings,
	validateSettings,
};

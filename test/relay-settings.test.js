'use strict';

const assert = require('assert');
const security = require('../src/security');
const relaySettings = require('../src/relay-settings');
const { resolveMaxTokens } = require('../src/token-policy');

const originalReadState = security.readState;
const originalWriteState = security.writeState;
const originalUpdateState = security.updateState;
let state = {};

try {
	security.readState = () => JSON.parse(JSON.stringify(state));
	security.writeState = (next) => { state = JSON.parse(JSON.stringify(next)); };
	security.updateState = (mutator) => {
		const next = mutator(JSON.parse(JSON.stringify(state)));
		state = JSON.parse(JSON.stringify(next));
		return state;
	};

	const initial = relaySettings.settings();
	assert.strictEqual(initial.codex_image_tool, 'image_gen');
	assert.strictEqual(relaySettings.publicSettings().codex_image_tool, 'image_gen');
	assert.strictEqual(relaySettings.resolved().codex_image_tool, 'image_gen');
	assert.deepStrictEqual(initial.cli_paths, {
		'codex-cli': '',
		'grok-cli': '',
		'antigravity-cli': '',
		'cursor-cli': '',
		'cli-process': '',
	});
	assert.deepStrictEqual(initial.token_defaults, { chat: '', 'media.analyze': '' });

	const saved = relaySettings.saveSettings({
		defaults: { chat: 'model-relay:antigravity-cli:auto' },
		cli_paths: {
			'antigravity-cli': '  C:\\Tools\\agy.exe  ',
			'grok-cli': 42,
			unexpected: 'ignored',
		},
	});
	assert.strictEqual(saved.defaults.chat, 'model-relay:antigravity-cli:auto');
	assert.strictEqual(saved.cli_paths['antigravity-cli'], 'C:\\Tools\\agy.exe');
	assert.strictEqual(saved.cli_paths['grok-cli'], '');
	assert.strictEqual(Object.prototype.hasOwnProperty.call(saved.cli_paths, 'unexpected'), false);
	assert.strictEqual(state.relay.cli_paths['antigravity-cli'], 'C:\\Tools\\agy.exe');
	assert.deepStrictEqual(saved.token_defaults, { chat: '', 'media.analyze': '' });
	assert.deepStrictEqual(state.relay.token_defaults, {});

	const tokenOverrides = relaySettings.saveSettings({ token_defaults: { chat: '16384', 'media.analyze': 512 } });
	assert.deepStrictEqual(tokenOverrides.token_defaults, { chat: 16384, 'media.analyze': 512 });
	assert.deepStrictEqual(state.relay.token_defaults, { chat: 16384, 'media.analyze': 512 });
	const invalidTokens = relaySettings.saveSettings({ token_defaults: { chat: 'not-a-number', 'media.analyze': 128001 } });
	assert.deepStrictEqual(invalidTokens.token_defaults, { chat: 16384, 'media.analyze': 512 });
	const clearedToken = relaySettings.saveSettings({ token_defaults: { chat: '', 'media.analyze': '   ' } });
	assert.deepStrictEqual(clearedToken.token_defaults, { chat: '', 'media.analyze': '' });
	assert.deepStrictEqual(state.relay.token_defaults, {});

	const preserved = relaySettings.saveSettings({ defaults: { chat: 'model-relay:codex:auto' } });
	assert.strictEqual(preserved.cli_paths['antigravity-cli'], 'C:\\Tools\\agy.exe');

	const pathsOnly = relaySettings.saveSettings({ cli_paths: { 'antigravity-cli': 'C:\\Tools\\agy.exe', 'codex-cli': 'C:\\Tools\\codex.exe' } });
	assert.strictEqual(pathsOnly.defaults.chat, 'model-relay:codex:auto');
	assert.strictEqual(pathsOnly.cli_paths['codex-cli'], 'C:\\Tools\\codex.exe');
	state = { relay: { token_defaults: { chat: 32768, 'media.analyze': Number.NaN, unexpected: 9999 } } };
	assert.deepStrictEqual(relaySettings.settings().token_defaults, { chat: 32768, 'media.analyze': '' });
	assert.strictEqual(resolveMaxTokens('chat'), 32768);
	assert.strictEqual(resolveMaxTokens('media.analyze'), 4096);

	const previousXaiKey = process.env.XAI_API_KEY;
	const previousRelayXaiKey = process.env.AI_MODEL_RELAY_XAI_API_KEY;
	try {
		delete process.env.XAI_API_KEY;
		delete process.env.AI_MODEL_RELAY_XAI_API_KEY;
		state = {};
		assert.strictEqual(relaySettings.settings().defaults.videos, 'model-relay:xai:imagine-video');
		state = { relay: { defaults: { videos: 'model-relay:openai-videos:sora-2' }, providers: { openai_videos: { enabled: true, api_key: 'sk-old' } } } };
		assert.strictEqual(relaySettings.settings().defaults.videos, 'model-relay:xai:imagine-video', 'removed OpenAI Videos default falls back');
		assert.strictEqual(relaySettings.settings().providers.openai_videos, undefined, 'stored OpenAI Videos settings are dropped');
		assert.strictEqual(relaySettings.resolved().providers.openai_videos, undefined);
		assert.strictEqual(relaySettings.driverOptions().video, undefined);
		state = { relay: { defaults: { videos: 'model-relay:grok-cli:video' } } };
		assert.strictEqual(relaySettings.settings().defaults.videos, 'model-relay:grok-cli:video');
	} finally {
		if (previousXaiKey === undefined) delete process.env.XAI_API_KEY;
		else process.env.XAI_API_KEY = previousXaiKey;
		if (previousRelayXaiKey === undefined) delete process.env.AI_MODEL_RELAY_XAI_API_KEY;
		else process.env.AI_MODEL_RELAY_XAI_API_KEY = previousRelayXaiKey;
	}

	const previousConcurrent = process.env.ALORBACH_CODEX_MAX_CONCURRENT_JOBS;
	const previousChatTimeout = process.env.ALORBACH_CODEX_CHAT_TIMEOUT_MS;
	try {
		delete process.env.XAI_API_KEY;
		delete process.env.AI_MODEL_RELAY_XAI_API_KEY;
		delete process.env.ALORBACH_CODEX_MAX_CONCURRENT_JOBS;
		delete process.env.ALORBACH_CODEX_CHAT_TIMEOUT_MS;
		state = {};
		const secret = 'xai-super-secret-key-9999';
		const savedProviders = relaySettings.saveSettings({
			runtime: { max_concurrent_jobs: 4, timeouts: { codex_chat_ms: 120000 } },
			providers: { xai: { api_key: secret, base_url: 'https://api.example.xai/v1', models: 'grok-4.6' } },
		});
		assert.strictEqual(savedProviders.runtime.max_concurrent_jobs, 4);
		assert.strictEqual(savedProviders.runtime.timeouts.codex_chat_ms, 120000);
		assert.strictEqual(savedProviders.providers.xai.api_key, secret);
		assert.strictEqual(savedProviders.defaults.videos, 'model-relay:xai:imagine-video');
		const published = relaySettings.publicSettings();
		assert.deepStrictEqual(published.providers.xai.api_key, { configured: true, suffix: '9999' });
		assert.strictEqual(published.providers.xai.base_url, 'https://api.example.xai/v1');
		assert.ok(!JSON.stringify(published).includes(secret));
		assert.strictEqual(relaySettings.resolved().runtime.max_concurrent_jobs, 4);
		assert.strictEqual(relaySettings.resolved().runtime.timeouts.codex_chat_ms, 120000);
		assert.strictEqual(relaySettings.driverOptions().xai.apiKey, secret);
		relaySettings.saveSettings({
			providers: {
				grok: { imagine_skill: '%USERPROFILE%\\.grok\\skills\\imagine\\SKILL.md' },
				antigravity: { state_dir: '%USERPROFILE%\\.gemini\\antigravity-cli' },
			},
		});
		const expandedHome = process.env.USERPROFILE || process.env.HOME || '';
		if (expandedHome) {
			assert.ok(relaySettings.driverOptions().grok.imagineSkillPath.startsWith(expandedHome));
			assert.ok(!relaySettings.driverOptions().grok.imagineSkillPath.includes('%USERPROFILE%'));
			assert.ok(relaySettings.driverOptions().antigravity.stateRoot.startsWith(expandedHome));
			assert.ok(!relaySettings.driverOptions().antigravity.stateRoot.includes('%USERPROFILE%'));
		}

		const kept = relaySettings.saveSettings({ providers: { xai: { api_key: '', base_url: 'https://api.example.xai/v1' } } });
		assert.strictEqual(kept.providers.xai.api_key, secret);
		const cleared = relaySettings.saveSettings({ providers: { xai: { clear_api_key: true } } });
		assert.strictEqual(cleared.providers.xai.api_key, '');
		assert.deepStrictEqual(relaySettings.publicSettings().providers.xai.api_key, { configured: false, suffix: '' });
		assert.ok(!JSON.stringify(relaySettings.publicSettings()).includes(secret));

		process.env.ALORBACH_CODEX_MAX_CONCURRENT_JOBS = '5';
		process.env.ALORBACH_CODEX_CHAT_TIMEOUT_MS = '90000';
		state = {};
		assert.strictEqual(relaySettings.resolved().runtime.max_concurrent_jobs, 5);
		assert.strictEqual(relaySettings.resolved().runtime.timeouts.codex_chat_ms, 90000);
		relaySettings.saveSettings({ runtime: { max_concurrent_jobs: 3, timeouts: { codex_chat_ms: 111000 } } });
		assert.strictEqual(relaySettings.resolved().runtime.max_concurrent_jobs, 3);
		assert.strictEqual(relaySettings.resolved().runtime.timeouts.codex_chat_ms, 111000);
		relaySettings.saveSettings({ runtime: { max_concurrent_jobs: '', timeouts: { codex_chat_ms: '' } } });
		assert.strictEqual(relaySettings.resolved().runtime.max_concurrent_jobs, 5);
		assert.strictEqual(relaySettings.resolved().runtime.timeouts.codex_chat_ms, 90000);
	} finally {
		if (previousXaiKey === undefined) delete process.env.XAI_API_KEY;
		else process.env.XAI_API_KEY = previousXaiKey;
		if (previousRelayXaiKey === undefined) delete process.env.AI_MODEL_RELAY_XAI_API_KEY;
		else process.env.AI_MODEL_RELAY_XAI_API_KEY = previousRelayXaiKey;
		if (previousConcurrent === undefined) delete process.env.ALORBACH_CODEX_MAX_CONCURRENT_JOBS;
		else process.env.ALORBACH_CODEX_MAX_CONCURRENT_JOBS = previousConcurrent;
		if (previousChatTimeout === undefined) delete process.env.ALORBACH_CODEX_CHAT_TIMEOUT_MS;
		else process.env.ALORBACH_CODEX_CHAT_TIMEOUT_MS = previousChatTimeout;
	}

	state = {};
	assert.strictEqual(relaySettings.settings().codex_image_tool, 'image_gen');
	const savedTool = relaySettings.saveSettings({ codex_image_tool: 'image_gen' });
	assert.strictEqual(savedTool.codex_image_tool, 'image_gen');
	assert.strictEqual(state.relay.codex_image_tool, 'image_gen');
	state.relay.defaults.chat = 'model-relay:antigravity-cli:auto';
	state.relay.defaults.images = 'model-relay:xai:imagine-image';
	const beforeToolOnly = relaySettings.settings();
	const toolOnly = relaySettings.saveSettings({ codex_image_tool: 'image_gen' });
	assert.strictEqual(toolOnly.codex_image_tool, 'image_gen');
	assert.strictEqual(toolOnly.defaults.chat, 'model-relay:antigravity-cli:auto');
	assert.strictEqual(toolOnly.defaults.images, 'model-relay:xai:imagine-image');
	assert.strictEqual(toolOnly.defaults.videos, beforeToolOnly.defaults.videos);
	assert.strictEqual(toolOnly.defaults.transcribe, beforeToolOnly.defaults.transcribe);
	assert.strictEqual(toolOnly.defaults['media.analyze'], beforeToolOnly.defaults['media.analyze']);
	assert.strictEqual(relaySettings.publicSettings().codex_image_tool, 'image_gen');
	assert.strictEqual(relaySettings.resolved().codex_image_tool, 'image_gen');
	assert.strictEqual(Object.prototype.hasOwnProperty.call(savedTool.providers, 'codex_image_tool'), false);
	const keptTool = relaySettings.saveSettings({ cli_paths: { 'codex-cli': 'C:\\Tools\\codex.exe' } });
	assert.strictEqual(keptTool.codex_image_tool, 'image_gen');
	assert.strictEqual(keptTool.cli_paths['codex-cli'], 'C:\\Tools\\codex.exe');
	const invalidTool = relaySettings.saveSettings({ codex_image_tool: 'shell' });
	assert.strictEqual(invalidTool.codex_image_tool, 'image_gen');
	assert.strictEqual(relaySettings.publicSettings().codex_image_tool, 'image_gen');
	const missingTool = relaySettings.saveSettings({ defaults: { chat: 'model-relay:codex:auto' } });
	assert.strictEqual(missingTool.codex_image_tool, 'image_gen');
	const explicitGenerations = relaySettings.saveSettings({ codex_image_tool: 'generations' });
	assert.strictEqual(explicitGenerations.codex_image_tool, 'generations');
	assert.strictEqual(state.relay.codex_image_tool, 'generations');
	assert.strictEqual(relaySettings.publicSettings().codex_image_tool, 'generations');
	assert.strictEqual(relaySettings.resolved().codex_image_tool, 'generations');
	const keptGenerations = relaySettings.saveSettings({ defaults: { chat: 'model-relay:codex:auto' } });
	assert.strictEqual(keptGenerations.codex_image_tool, 'generations');

	const openAiEnvNames = ['OPENAI_API_KEY', 'AI_MODEL_RELAY_OPENAI_API_KEY', 'OPENAI_BASE_URL', 'AI_MODEL_RELAY_OPENAI_BASE_URL', 'AI_MODEL_RELAY_OPENAI_IMAGE_TIMEOUT_MS'];
	const previousOpenAiEnv = {};
	for (const name of openAiEnvNames) {
		previousOpenAiEnv[name] = process.env[name];
		delete process.env[name];
	}
	const stateBeforeOpenAi = state;
	try {
		state = {};
		assert.deepStrictEqual(relaySettings.publicSettings().providers.openai, { api_key: { configured: false, suffix: '' }, base_url: '' });
		assert.strictEqual(relaySettings.resolved().providers.openai.api_key, '');
		assert.strictEqual(relaySettings.resolved().providers.openai.base_url, 'https://api.openai.com/v1');
		assert.strictEqual(relaySettings.driverOptions().openai.imageTimeoutMs, 900000);
		const openAiSecret = 'sk-openai-FULLKEYVALUE-7777';
		relaySettings.saveSettings({ providers: { openai: { api_key: openAiSecret, base_url: ' https://openai.example.test/v1 ' } } });
		assert.strictEqual(relaySettings.settings().providers.openai.api_key, openAiSecret);
		const openAiPublic = relaySettings.publicSettings();
		assert.deepStrictEqual(openAiPublic.providers.openai.api_key, { configured: true, suffix: '7777' });
		assert.strictEqual(openAiPublic.providers.openai.base_url, 'https://openai.example.test/v1');
		assert.ok(!JSON.stringify(openAiPublic).includes(openAiSecret), 'the full key is never published');
		const openAiDriver = relaySettings.driverOptions().openai;
		assert.strictEqual(openAiDriver.apiKey, openAiSecret);
		assert.strictEqual(openAiDriver.baseUrl, 'https://openai.example.test/v1');
		relaySettings.saveSettings({ providers: { openai: { api_key: '' } } });
		assert.strictEqual(relaySettings.settings().providers.openai.api_key, openAiSecret, 'a blank key keeps the stored key');
		relaySettings.saveSettings({ providers: { anthropic: { models: 'claude-opus-5-5' } } });
		assert.strictEqual(relaySettings.settings().providers.openai.api_key, openAiSecret, 'unrelated provider saves keep the key');
		relaySettings.saveSettings({ providers: { openai: { clear_api_key: true } } });
		assert.strictEqual(relaySettings.settings().providers.openai.api_key, '');
		assert.deepStrictEqual(relaySettings.publicSettings().providers.openai.api_key, { configured: false, suffix: '' });
		process.env.AI_MODEL_RELAY_OPENAI_API_KEY = 'sk-openai-env-ALT-1111';
		assert.strictEqual(relaySettings.resolved().providers.openai.api_key, 'sk-openai-env-ALT-1111');
		process.env.OPENAI_API_KEY = 'sk-openai-env-MAIN-2222';
		assert.strictEqual(relaySettings.resolved().providers.openai.api_key, 'sk-openai-env-MAIN-2222', 'OPENAI_API_KEY wins over the Relay-specific name');
		assert.deepStrictEqual(relaySettings.publicSettings().providers.openai.api_key, { configured: false, suffix: '' }, 'environment keys are not reported as saved keys');
		relaySettings.saveSettings({ providers: { openai: { base_url: '' } } });
		process.env.OPENAI_BASE_URL = 'https://env.example.test/v1';
		assert.strictEqual(relaySettings.driverOptions().openai.baseUrl, 'https://env.example.test/v1');
		relaySettings.saveSettings({ providers: { openai: { api_key: openAiSecret } } });
		assert.strictEqual(relaySettings.resolved().providers.openai.api_key, openAiSecret, 'a stored key wins over the environment');
		process.env.AI_MODEL_RELAY_OPENAI_IMAGE_TIMEOUT_MS = '123000';
		assert.strictEqual(relaySettings.driverOptions().openai.imageTimeoutMs, 123000);
		relaySettings.saveSettings({ runtime: { timeouts: { openai_image_ms: '456000' } } });
		assert.strictEqual(relaySettings.driverOptions().openai.imageTimeoutMs, 456000, 'a saved timeout wins over the environment');
	} finally {
		state = stateBeforeOpenAi;
		for (const name of openAiEnvNames) {
			if (previousOpenAiEnv[name] === undefined) delete process.env[name];
			else process.env[name] = previousOpenAiEnv[name];
		}
	}

	const anthropicEnvNames = ['ANTHROPIC_API_KEY', 'AI_MODEL_RELAY_ANTHROPIC_API_KEY', 'ANTHROPIC_ADMIN_KEY', 'AI_MODEL_RELAY_ANTHROPIC_ADMIN_KEY', 'ANTHROPIC_BASE_URL', 'AI_MODEL_RELAY_ANTHROPIC_BASE_URL', 'AI_MODEL_RELAY_ANTHROPIC_MODELS', 'AI_MODEL_RELAY_ANTHROPIC_CHAT_TIMEOUT_MS'];
	const previousAnthropicEnv = {};
	for (const name of anthropicEnvNames) {
		previousAnthropicEnv[name] = process.env[name];
		delete process.env[name];
	}
	try {
		state = {};
		const apiKey = 'sk-ant-api03-FULLKEYVALUEabcd';
		const adminKey = 'sk-ant-admin01-FULLADMINKEYwxyz';
		relaySettings.saveSettings({ providers: { anthropic: { api_key: apiKey, admin_api_key: adminKey } } });
		let pub = relaySettings.publicSettings();
		assert.deepStrictEqual(pub.providers.anthropic.api_key, { configured: true, suffix: 'abcd' });
		assert.deepStrictEqual(pub.providers.anthropic.admin_api_key, { configured: true, suffix: 'wxyz' });
		assert.ok(!JSON.stringify(pub).includes(apiKey));
		assert.ok(!JSON.stringify(pub).includes(adminKey));

		relaySettings.saveSettings({ providers: { anthropic: { api_key: '', admin_api_key: '' } } });
		assert.strictEqual(relaySettings.settings().providers.anthropic.api_key, apiKey);
		assert.strictEqual(relaySettings.settings().providers.anthropic.admin_api_key, adminKey);

		relaySettings.saveSettings({ providers: { anthropic: { clear_admin_api_key: true } } });
		assert.strictEqual(relaySettings.settings().providers.anthropic.admin_api_key, '');
		assert.strictEqual(relaySettings.settings().providers.anthropic.api_key, apiKey);

		// Credit balance: normalized and stamped.
		const stamped = relaySettings.saveSettings({ providers: { anthropic: { credit_balance_usd: '123,45' } } });
		assert.strictEqual(stamped.providers.anthropic.credit_balance_usd, '123.45');
		const asOf = stamped.providers.anthropic.credit_balance_as_of;
		assert.ok(asOf && Number.isFinite(Date.parse(asOf)));
		assert.strictEqual(new Date(asOf).toISOString(), asOf);
		// Same balance again keeps the stamp; a plain read keeps it too.
		const again = relaySettings.saveSettings({ providers: { anthropic: { credit_balance_usd: '123.45' } } });
		assert.strictEqual(again.providers.anthropic.credit_balance_as_of, asOf);
		assert.strictEqual(relaySettings.settings().providers.anthropic.credit_balance_as_of, asOf);
		// A different balance re-stamps.
		for (const until = Date.now() + 15; Date.now() < until;);
		const restamped = relaySettings.saveSettings({ providers: { anthropic: { credit_balance_usd: '50' } } });
		assert.strictEqual(restamped.providers.anthropic.credit_balance_usd, '50');
		assert.notStrictEqual(restamped.providers.anthropic.credit_balance_as_of, asOf);
		assert.ok(restamped.providers.anthropic.credit_balance_as_of);
		// Clearing the balance clears the stamp.
		const cleared = relaySettings.saveSettings({ providers: { anthropic: { credit_balance_usd: '' } } });
		assert.strictEqual(cleared.providers.anthropic.credit_balance_usd, '');
		assert.strictEqual(cleared.providers.anthropic.credit_balance_as_of, '');

		// Only plain decimals are accepted; thousands separators, negatives, exponents, and text are explicit errors and save nothing.
		for (const bad of ['1,000.50', '1.000,50', '-5', 'abc', '12.345', '1e3']) {
			assert.throws(
				() => relaySettings.saveSettings({ providers: { anthropic: { credit_balance_usd: bad } } }),
				(error) => error.code === 'invalid_settings' && /Credit balance must be a dollar amount/.test(error.message),
				bad,
			);
			assert.strictEqual(relaySettings.settings().providers.anthropic.credit_balance_usd, '', bad);
		}
		// Above the maximum is an explicit error too, not a silent keep of the previous value.
		assert.throws(
			() => relaySettings.saveSettings({ providers: { anthropic: { credit_balance_usd: '100000000.01' } } }),
			(error) => error.code === 'invalid_settings' && /max 100,000,000/.test(error.message),
		);
		assert.strictEqual(relaySettings.settings().providers.anthropic.credit_balance_usd, '');
		assert.strictEqual(relaySettings.saveSettings({ providers: { anthropic: { credit_balance_usd: '100000000' } } }).providers.anthropic.credit_balance_usd, '100000000');
		relaySettings.saveSettings({ providers: { anthropic: { credit_balance_usd: '' } } });
		assert.strictEqual(relaySettings.saveSettings({ providers: { anthropic: { credit_balance_usd: ' 7,5 ' } } }).providers.anthropic.credit_balance_usd, '7.5');
		relaySettings.saveSettings({ providers: { anthropic: { credit_balance_usd: '' } } });

		// Monthly limit: invalid input is an explicit error and the previous value is kept.
		relaySettings.saveSettings({ providers: { anthropic: { monthly_limit_usd: '100' } } });
		assert.strictEqual(relaySettings.settings().providers.anthropic.monthly_limit_usd, '100');
		for (const bad of ['abc', '-5', '1e3', '100000001']) {
			assert.throws(
				() => relaySettings.saveSettings({ providers: { anthropic: { monthly_limit_usd: bad, api_key: 'sk-ant-should-not-save' } } }),
				(error) => error.code === 'invalid_settings' && /Monthly spend limit must be a dollar amount/.test(error.message),
				bad,
			);
			assert.strictEqual(relaySettings.settings().providers.anthropic.monthly_limit_usd, '100', bad);
			assert.strictEqual(relaySettings.settings().providers.anthropic.api_key, apiKey, bad);
		}
		assert.doesNotThrow(() => relaySettings.validateSettings({ providers: { anthropic: { monthly_limit_usd: '', credit_balance_usd: null } } }));
		assert.doesNotThrow(() => relaySettings.validateSettings({ defaults: { chat: 'x' } }));

		// Re-baselining: same balance keeps the stamp unless credit_balance_rebaseline forces a new one.
		const base = relaySettings.saveSettings({ providers: { anthropic: { credit_balance_usd: '80' } } });
		const baseAsOf = base.providers.anthropic.credit_balance_as_of;
		for (const until = Date.now() + 15; Date.now() < until;);
		const keptStamp = relaySettings.saveSettings({ providers: { anthropic: { credit_balance_usd: '80' } } });
		assert.strictEqual(keptStamp.providers.anthropic.credit_balance_as_of, baseAsOf);
		const rebased = relaySettings.saveSettings({ providers: { anthropic: { credit_balance_usd: '80', credit_balance_rebaseline: true } } });
		assert.strictEqual(rebased.providers.anthropic.credit_balance_usd, '80');
		assert.notStrictEqual(rebased.providers.anthropic.credit_balance_as_of, baseAsOf);
		assert.ok(Date.parse(rebased.providers.anthropic.credit_balance_as_of) > Date.parse(baseAsOf));
		assert.ok(!('credit_balance_rebaseline' in relaySettings.settings().providers.anthropic));
		// Rebaseline without a balance does not stamp anything.
		const noBalance = relaySettings.saveSettings({ providers: { anthropic: { credit_balance_usd: '', credit_balance_rebaseline: true } } });
		assert.strictEqual(noBalance.providers.anthropic.credit_balance_as_of, '');

		// A client-supplied credit_balance_as_of is never trusted on save; stored stamps survive reads and non-provider saves.
		const trusted = relaySettings.saveSettings({ providers: { anthropic: { credit_balance_usd: '60' } } });
		const trustedAsOf = trusted.providers.anthropic.credit_balance_as_of;
		assert.ok(trustedAsOf);
		for (const until = Date.now() + 15; Date.now() < until;);
		const bogus = '2000-01-01T00:00:00.000Z';
		const changedWithEcho = relaySettings.saveSettings({ providers: { anthropic: { credit_balance_usd: '61', credit_balance_as_of: bogus } } });
		assert.notStrictEqual(changedWithEcho.providers.anthropic.credit_balance_as_of, bogus);
		assert.ok(Date.parse(changedWithEcho.providers.anthropic.credit_balance_as_of) > Date.parse(trustedAsOf));
		const changedAsOf = changedWithEcho.providers.anthropic.credit_balance_as_of;
		const sameWithEcho = relaySettings.saveSettings({ providers: { anthropic: { credit_balance_usd: '61', credit_balance_as_of: bogus } } });
		assert.strictEqual(sameWithEcho.providers.anthropic.credit_balance_as_of, changedAsOf);
		assert.strictEqual(relaySettings.settings().providers.anthropic.credit_balance_as_of, changedAsOf);
		relaySettings.saveSettings({ runtime: { max_concurrent_jobs: '3' } });
		assert.strictEqual(relaySettings.settings().providers.anthropic.credit_balance_as_of, changedAsOf);
		relaySettings.saveSettings({ providers: { anthropic: { credit_balance_usd: '' } } });

		const anthropicDriver = relaySettings.driverOptions().anthropic;
		assert.strictEqual(anthropicDriver.apiKey, apiKey);
		assert.strictEqual(anthropicDriver.baseUrl, 'https://api.anthropic.com');
		assert.strictEqual(anthropicDriver.chatTimeoutMs, 600000);
		assert.ok('models' in anthropicDriver);
	} finally {
		for (const name of anthropicEnvNames) {
			if (previousAnthropicEnv[name] === undefined) delete process.env[name];
			else process.env[name] = previousAnthropicEnv[name];
		}
	}

	console.log('relay settings tests passed');
} finally {
	security.readState = originalReadState;
	security.writeState = originalWriteState;
	security.updateState = originalUpdateState;
}

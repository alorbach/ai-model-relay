'use strict';

const assert = require('assert');
const { createBackendRegistry, createOpenAiApiDriver, providerFromPayload } = require('../src/backend-registry');
const { SUNBURST_IMAGE_SIZE_CONSTRAINTS, canonicalConstrainedImageSize, isCompleteImageCapabilityContract } = require('../src/image-capabilities');

const savedEnv = {};
for (const name of ['OPENAI_API_KEY', 'AI_MODEL_RELAY_OPENAI_API_KEY', 'OPENAI_BASE_URL', 'AI_MODEL_RELAY_OPENAI_BASE_URL', 'AI_MODEL_RELAY_OPENAI_IMAGE_TIMEOUT_MS']) {
	savedEnv[name] = process.env[name];
	delete process.env[name];
}

const KEY = 'sk-openai-TESTSECRETVALUE-0042';
const MODEL = 'model-relay:openai:gpt-image-2.5-sunburst';

function pngBytes(extra = 24, seed = 0) {
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(extra, seed)]);
}

const PNG_B64 = pngBytes().toString('base64');

function dataUrl(mime, seed = 1) {
	const bytes = mime === 'image/png' ? pngBytes(16, seed) : Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, seed)]);
	return `data:${mime};base64,${bytes.toString('base64')}`;
}

function fakeResponse(status, body, headers = {}) {
	return {
		ok: status >= 200 && status < 300,
		status,
		headers: new Headers(headers),
		text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
	};
}

function recorder(responder) {
	const calls = [];
	const fetch = async (url, init = {}) => {
		calls.push({ url, init, headers: init.headers || {}, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body });
		return responder(url, init, calls.length);
	};
	return { calls, fetch };
}

const okBody = (extra = {}) => ({
	created: 1,
	data: [{ b64_json: PNG_B64 }],
	size: '2336x3504',
	quality: 'max',
	output_format: 'png',
	usage: { input_tokens: 100, output_tokens: 6000, total_tokens: 6100, input_tokens_details: { text_tokens: 100, image_tokens: 0 } },
	...extra,
});

const codexStub = {
	checkStatus: () => ({ success: true, message: 'ready' }),
	capabilities: () => ({ success: true, bridge_features: { chat: true, images: true }, codex: { version: 'codex mock' } }),
	models: () => ({ success: true, models: { text: ['codex-local:auto'], image: [] } }),
	asrStatus: () => ({ enabled: false, ready: false, models: [] }),
	chat: (payload) => Promise.resolve({ success: true, response: { model: payload.model } }),
};

function newDriver(responder = () => fakeResponse(200, okBody()), extra = {}) {
	const rec = recorder(responder);
	return { rec, driver: createOpenAiApiDriver({ apiKey: KEY, baseUrl: 'https://x.test/v1/', fetch: rec.fetch, ...extra }) };
}

function newRegistry(responder = () => fakeResponse(200, okBody())) {
	const rec = recorder(responder);
	return { rec, registry: createBackendRegistry({ codex: codexStub, openai: { apiKey: KEY, baseUrl: 'https://x.test/v1', fetch: rec.fetch } }) };
}

function assertNoKey(value) {
	assert.ok(!JSON.stringify(value).includes(KEY), 'the API key must never appear in a result');
	assert.ok(!JSON.stringify(value).includes('TESTSECRETVALUE'), 'no part of the API key may appear in a result');
}

async function testCatalog() {
	const unready = createOpenAiApiDriver({});
	assert.strictEqual(unready.id, 'openai-api');
	assert.strictEqual(unready.label, 'OpenAI API');
	assert.strictEqual(unready.kind, 'api');
	assert.deepStrictEqual(unready.job_types, ['images']);
	assert.strictEqual(unready.capabilities().ready, false);
	assert.strictEqual(unready.checkStatus().success, false);
	const unreadyModel = unready.models()[0];
	assert.strictEqual(unreadyModel.ready, false);
	assert.ok(!isCompleteImageCapabilityContract(unreadyModel), 'a model without a key is not offered');

	const driver = createOpenAiApiDriver({ apiKey: KEY });
	assert.strictEqual(driver.capabilities().ready, true);
	assert.ok(!JSON.stringify(driver.capabilities()).includes(KEY));
	assert.ok(!JSON.stringify(driver.checkStatus()).includes(KEY));
	const models = driver.models();
	assert.strictEqual(models.length, 2);
	const model = models[0];
	assert.strictEqual(model.id, MODEL);
	assert.strictEqual(model.type, 'image');
	assert.strictEqual(model.backend, 'openai-api');
	assert.deepStrictEqual(model.job_types, ['images']);
	assert.ok(isCompleteImageCapabilityContract(model));
	const caps = model.image_capabilities;
	assert.deepStrictEqual(caps.supported_sizes, ['1024x1024', '1024x1536', '1536x1024', '2048x2048', '2336x3504', '3504x2336', '2528x3280', '3280x2528', '2160x3840', '3840x2160']);
	assert.deepStrictEqual(caps.supported_qualities, ['low', 'medium', 'high', 'xhigh', 'max']);
	assert.deepStrictEqual(caps.supported_backgrounds, ['opaque', 'transparent']);
	assert.deepStrictEqual(caps.supported_output_formats, ['image/png', 'image/jpeg', 'image/webp']);
	assert.strictEqual(caps.resolution_mode, 'native_scale');
	assert.strictEqual(caps.quality_delivery, 'native');
	assert.strictEqual(caps.background_delivery, 'native');
	assert.strictEqual(caps.reference_images_max, 16);
	assert.strictEqual(caps.candidate_count_max, 1);
	assert.strictEqual(caps.cloud_upload, true);
	assert.deepStrictEqual(caps.size_constraints, SUNBURST_IMAGE_SIZE_CONSTRAINTS);
	assert.ok(!('preserve_auto_quality' in caps));
	assert.deepStrictEqual(Object.keys(caps.provider_options).sort(), ['background', 'quality', 'size']);
	assert.strictEqual(caps.provider_options.size.delivery, 'native');
	const sizeOption = model.test_options.find((option) => option.key === 'size');
	assert.strictEqual(sizeOption.choices[0].value, 'auto');
	assert.ok(sizeOption.choices.every((choice) => choice.value === 'auto' || canonicalConstrainedImageSize(choice.value)), 'every preset size satisfies the size constraints');
	assert.ok(sizeOption.choices.find((choice) => choice.value === '2336x3504').label.includes('2336 × 3504'));
	assert.ok(model.test_options.every((option) => option.delivery === 'direct'));

	const { registry } = newRegistry();
	const entry = registry.models().find((item) => item.id === MODEL);
	assert.ok(entry && entry.ready === true && isCompleteImageCapabilityContract(entry));
	const unreadyRegistry = createBackendRegistry({ codex: codexStub });
	assert.strictEqual(unreadyRegistry.models().find((item) => item.id === MODEL).ready, false);
	assert.strictEqual(unreadyRegistry.list().find((item) => item.id === 'openai-api').capabilities().ready, false);
	const capabilities = registry.capabilities().find((item) => item.id === 'openai-api');
	assert.strictEqual(capabilities.provider_kind, 'api');
	assert.deepStrictEqual(capabilities.job_types, ['images']);
	assert.strictEqual(providerFromPayload({ model: MODEL }), 'openai-api');
	assert.strictEqual(registry.getDriverById('openai').id, 'openai-api');
	assert.strictEqual(registry.getDriverById('openai-api').id, 'openai-api');
	assert.strictEqual(registry.resolve('images', { provider: 'openai', prompt: 'x', cloud_upload_confirmed: true }).payload.model, MODEL);
	const unknownModel = registry.resolve('images', { model: 'model-relay:openai:other', prompt: 'x', cloud_upload_confirmed: true });
	assert.strictEqual(unknownModel.error.code, 'backend_model_unknown');
}

async function testEnvFallback() {
	process.env.AI_MODEL_RELAY_OPENAI_API_KEY = 'sk-env-alt';
	assert.strictEqual(createOpenAiApiDriver({}).capabilities().ready, true);
	delete process.env.AI_MODEL_RELAY_OPENAI_API_KEY;
	process.env.OPENAI_API_KEY = 'sk-env-main';
	process.env.OPENAI_BASE_URL = 'https://env.test/v1/';
	const rec = recorder(() => fakeResponse(200, okBody()));
	const driver = createOpenAiApiDriver({ fetch: rec.fetch });
	assert.strictEqual(driver.capabilities().ready, true);
	await driver.images({ prompt: 'x' });
	assert.strictEqual(rec.calls[0].url, 'https://env.test/v1/images/generations');
	assert.strictEqual(rec.calls[0].headers.Authorization, 'Bearer sk-env-main');
	delete process.env.OPENAI_API_KEY;
	delete process.env.OPENAI_BASE_URL;
	process.env.AI_MODEL_RELAY_OPENAI_BASE_URL = 'https://env-alt.test/v1';
	const alt = recorder(() => fakeResponse(200, okBody()));
	await createOpenAiApiDriver({ apiKey: 'k', fetch: alt.fetch }).images({ prompt: 'x' });
	assert.strictEqual(alt.calls[0].url, 'https://env-alt.test/v1/images/generations');
	delete process.env.AI_MODEL_RELAY_OPENAI_BASE_URL;
	const defaultUrl = recorder(() => fakeResponse(200, okBody()));
	await createOpenAiApiDriver({ apiKey: 'k', fetch: defaultUrl.fetch }).images({ prompt: 'x' });
	assert.strictEqual(defaultUrl.calls[0].url, 'https://api.openai.com/v1/images/generations');
}

async function testGenerations() {
	const { rec, driver } = newDriver();
	const result = await driver.images({ model: MODEL, prompt: '  A lighthouse  ', size: '2336x3504', quality: 'max', background: 'opaque', output_format: 'image/png', n: 1 });
	assert.strictEqual(result.success, true, JSON.stringify(result));
	assert.strictEqual(rec.calls.length, 1);
	const call = rec.calls[0];
	assert.strictEqual(call.url, 'https://x.test/v1/images/generations');
	assert.strictEqual(call.init.method, 'POST');
	assert.strictEqual(call.headers.Authorization, `Bearer ${KEY}`);
	assert.strictEqual(call.headers['Content-Type'], 'application/json');
	assert.deepStrictEqual(call.body, { model: 'gpt-image-2.5-sunburst', prompt: 'A lighthouse', n: 1, size: '2336x3504', quality: 'max', background: 'opaque', output_format: 'png' });
	assert.ok(!('response_format' in call.body), 'GPT image models reject response_format');
	assert.ok(call.init.signal, 'every request carries a timeout signal');

	// auto and empty values are left to the provider.
	for (const options of [{ size: 'auto', quality: 'auto', background: 'auto' }, { size: '', quality: '', background: '' }, {}]) {
		const auto = newDriver();
		await auto.driver.images({ prompt: 'x', ...options });
		assert.deepStrictEqual(auto.rec.calls[0].body, { model: 'gpt-image-2.5-sunburst', prompt: 'x', n: 1, output_format: 'png' });
	}
	for (const [format, expected] of [['png', 'png'], ['image/jpeg', 'jpeg'], ['jpg', 'jpeg'], ['image/webp', 'webp'], ['', 'png']]) {
		const formatted = newDriver();
		await formatted.driver.images({ prompt: 'x', output_format: format });
		assert.strictEqual(formatted.rec.calls[0].body.output_format, expected, format);
	}
	for (const quality of ['low', 'medium', 'high', 'xhigh', 'max']) {
		const q = newDriver();
		await q.driver.images({ prompt: 'x', quality: quality.toUpperCase() });
		assert.strictEqual(q.rec.calls[0].body.quality, quality);
	}
	const transparent = newDriver();
	await transparent.driver.images({ prompt: 'x', background: 'transparent', output_format: 'image/png' });
	assert.strictEqual(transparent.rec.calls[0].body.background, 'transparent');

	// Direct driver calls validate too, before any fetch.
	const strict = newDriver();
	for (const [payload, code] of [
		[{ prompt: '' }, 'openai_image_prompt_required'],
		[{ prompt: 'x', size: '2337x3504' }, 'openai_image_size_invalid'],
		[{ prompt: 'x', size: '4000x4000' }, 'openai_image_size_invalid'],
		[{ prompt: 'x', size: '1024x256' }, 'openai_image_size_invalid'],
		[{ prompt: 'x', quality: 'ultra' }, 'openai_image_quality_invalid'],
		[{ prompt: 'x', background: 'green' }, 'openai_image_background_invalid'],
		[{ prompt: 'x', output_format: 'gif' }, 'openai_image_format_invalid'],
		[{ prompt: 'x', background: 'transparent', output_format: 'jpeg' }, 'openai_image_background_invalid'],
		[{ prompt: 'x', n: 2 }, 'openai_image_count_invalid'],
		[{ prompt: 'x', candidate_count: 3 }, 'openai_image_count_invalid'],
	]) {
		const failed = await strict.driver.images(payload);
		assert.strictEqual(failed.success, false, JSON.stringify(payload));
		assert.strictEqual(failed.category, 'validation', JSON.stringify(payload));
		assert.strictEqual(failed.code, code, JSON.stringify(payload));
	}
	assert.strictEqual(strict.rec.calls.length, 0);
}

async function testResultShape() {
	const { driver } = newDriver(() => fakeResponse(200, okBody({ model: 'gpt-image-2.5-sunburst-2026-12-01', background: 'opaque' }), { 'x-request-id': 'req_123' }));
	const result = await driver.images({ prompt: 'x', size: '2336x3504', quality: 'max', output_format: 'png' });
	assert.strictEqual(result.success, true);
	assert.strictEqual(result.response.data.length, 1);
	assert.strictEqual(result.response.data[0].b64_json, PNG_B64);
	assert.strictEqual(result.response.data[0].mime_type, 'image/png');
	const details = result.response.provider_details;
	assert.strictEqual(details.provider, 'openai-api');
	assert.strictEqual(details.model, 'gpt-image-2.5-sunburst-2026-12-01');
	assert.strictEqual(details.image_route, 'generations');
	assert.strictEqual(details.reference_attachment_count, 0);
	assert.strictEqual(details.requested_size, '2336x3504');
	assert.strictEqual(details.response_size, '2336x3504');
	assert.strictEqual(details.requested_quality, 'max');
	assert.strictEqual(details.response_quality, 'max');
	assert.strictEqual(details.requested_output_format, 'png');
	assert.strictEqual(details.response_output_format, 'png');
	assert.strictEqual(details.response_background, 'opaque');
	assert.strictEqual(details.request_id, 'req_123');
	assert.deepStrictEqual(details.usage, { input_tokens: 100, output_tokens: 6000, total_tokens: 6100, input_tokens_details: { text_tokens: 100, image_tokens: 0 } });
	assert.strictEqual(details.estimated_cost_usd, 0.1805);
	assertNoKey(result);

	// The mime type follows the delivered bytes, not the request.
	const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);
	const delivered = newDriver(() => fakeResponse(200, okBody({ data: [{ b64_json: jpeg.toString('base64') }] })));
	const jpegResult = await delivered.driver.images({ prompt: 'x', output_format: 'png' });
	assert.strictEqual(jpegResult.response.data[0].mime_type, 'image/jpeg');
	const riff = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]);
	const webp = newDriver(() => fakeResponse(200, okBody({ data: [{ b64_json: riff.toString('base64') }] })));
	assert.strictEqual((await webp.driver.images({ prompt: 'x', output_format: 'webp' })).response.data[0].mime_type, 'image/webp');

	// A response without a size, quality, or model still succeeds and reports unknowns as null.
	const sparse = newDriver(() => fakeResponse(200, { data: [{ b64_json: PNG_B64 }] }));
	const sparseResult = await sparse.driver.images({ prompt: 'x' });
	assert.strictEqual(sparseResult.success, true);
	assert.strictEqual(sparseResult.response.provider_details.response_size, null);
	assert.strictEqual(sparseResult.response.provider_details.usage, null);
	assert.strictEqual(sparseResult.response.provider_details.estimated_cost_usd, null);
	assert.strictEqual(sparseResult.response.provider_details.requested_size, 'auto');
	assert.strictEqual(sparseResult.response.provider_details.model, 'gpt-image-2.5-sunburst');

	// A 3840-edge PNG as base64 is larger than the generic 8 MiB JSON cap.
	const large = Buffer.concat([pngBytes(0), Buffer.alloc(9 * 1024 * 1024, 7)]);
	const bigDriver = newDriver(() => fakeResponse(200, okBody({ data: [{ b64_json: large.toString('base64') }] })));
	const bigResult = await bigDriver.driver.images({ prompt: 'x', size: '3840x2160' });
	assert.strictEqual(bigResult.success, true);
	assert.strictEqual(Buffer.from(bigResult.response.data[0].b64_json, 'base64').length, large.length);
	assert.strictEqual(bigResult.response.provider_details.image_bytes, large.length);
}

async function testEdits() {
	const png = dataUrl('image/png', 1);
	const jpeg = dataUrl('image/jpeg', 2);
	const objectRef = { b64_json: pngBytes(16, 3).toString('base64'), mime_type: 'image/png' };
	for (const refs of [[png], [png, jpeg, objectRef]]) {
		const { rec, driver } = newDriver();
		const result = await driver.images({ prompt: 'Edit this', size: '2336x3504', quality: 'high', output_format: 'jpeg', background: 'auto', reference_images: refs });
		assert.strictEqual(result.success, true, JSON.stringify(result));
		const call = rec.calls[0];
		assert.strictEqual(call.url, 'https://x.test/v1/images/edits');
		assert.strictEqual(call.headers.Authorization, `Bearer ${KEY}`);
		assert.ok(!('Content-Type' in call.headers) && !('content-type' in call.headers), 'fetch sets the multipart boundary itself');
		const form = call.init.body;
		assert.ok(form instanceof FormData);
		const names = [...form.keys()];
		assert.deepStrictEqual(names.filter((name) => name !== 'image[]'), ['model', 'prompt', 'n', 'size', 'quality', 'output_format']);
		assert.strictEqual(form.get('model'), 'gpt-image-2.5-sunburst');
		assert.strictEqual(form.get('prompt'), 'Edit this');
		assert.strictEqual(form.get('n'), '1');
		assert.strictEqual(form.get('size'), '2336x3504');
		assert.strictEqual(form.get('quality'), 'high');
		assert.strictEqual(form.get('output_format'), 'jpeg');
		assert.ok(!form.has('background') && !form.has('response_format'));
		const files = form.getAll('image[]');
		assert.strictEqual(files.length, refs.length);
		assert.deepStrictEqual(files.map((file) => file.name), refs.length === 1 ? ['reference-1.png'] : ['reference-1.png', 'reference-2.jpg', 'reference-3.png']);
		assert.deepStrictEqual(files.map((file) => file.type), refs.length === 1 ? ['image/png'] : ['image/png', 'image/jpeg', 'image/png']);
		// Order is preserved byte for byte.
		const bytes = [];
		for (const file of files) bytes.push(Buffer.from(await file.arrayBuffer()));
		assert.strictEqual(bytes[0].equals(pngBytes(16, 1)), true);
		if (refs.length === 3) {
			assert.strictEqual(bytes[1][0], 0xff);
			assert.strictEqual(bytes[1][bytes[1].length - 1], 2);
			assert.strictEqual(bytes[2].equals(pngBytes(16, 3)), true);
		}
		assert.strictEqual(result.response.provider_details.image_route, 'edits');
		assert.strictEqual(result.response.provider_details.reference_attachment_count, refs.length);
		assertNoKey(result);
	}

	// Sixteen references are accepted; the seventeenth is rejected before any fetch.
	const sixteen = newDriver();
	const accepted = await sixteen.driver.images({ prompt: 'x', reference_images: Array.from({ length: 16 }, (_, index) => dataUrl('image/png', index)) });
	assert.strictEqual(accepted.success, true);
	assert.strictEqual(sixteen.rec.calls[0].init.body.getAll('image[]').length, 16);
	const seventeen = newDriver();
	const rejected = await seventeen.driver.images({ prompt: 'x', reference_images: Array.from({ length: 17 }, (_, index) => dataUrl('image/png', index)) });
	assert.strictEqual(rejected.success, false);
	assert.strictEqual(rejected.category, 'validation');
	assert.strictEqual(rejected.code, 'openai_image_reference_invalid');
	assert.strictEqual(seventeen.rec.calls.length, 0);

	// References other than PNG/JPEG/WebP data URLs or { b64_json, mime_type } objects are refused.
	for (const bad of ['https://img.test/a.png', 'data:image/gif;base64,R0lGODlh', '/tmp/a.png', { b64_json: '', mime_type: 'image/png' }, { b64_json: pngBytes().toString('base64'), mime_type: 'image/gif' }]) {
		const invalid = newDriver();
		const failed = await invalid.driver.images({ prompt: 'x', reference_images: [bad] });
		assert.strictEqual(failed.code, 'openai_image_reference_invalid', JSON.stringify(bad));
		assert.strictEqual(invalid.rec.calls.length, 0);
	}
	// Local file paths are not read.
	const paths = newDriver();
	const pathResult = await paths.driver.images({ prompt: 'x', referenced_image_paths: ['C:\\a.png'] });
	assert.strictEqual(pathResult.response.provider_details.image_route, 'generations');
}

async function testRegistryValidation() {
	const { rec, registry } = newRegistry();
	const base = { model: MODEL, prompt: 'x', output_format: 'png', cloud_upload_confirmed: true };
	const accepted = await registry.run('images', { ...base, size: '2336x3504', quality: 'max' });
	assert.strictEqual(accepted.success, true, JSON.stringify(accepted));
	assert.strictEqual(rec.calls.length, 1);
	assert.strictEqual(rec.calls[0].body.size, '2336x3504');
	assert.strictEqual(rec.calls[0].body.quality, 'max');
	assert.strictEqual(rec.calls[0].body.output_format, 'png');
	// Any other valid size is accepted, not only the presets.
	const custom = await registry.run('images', { ...base, size: '1920x1088' });
	assert.strictEqual(custom.success, true);
	assert.strictEqual(rec.calls[1].body.size, '1920x1088');
	// Capabilities-level options reach the driver the same way as provider_options.
	const nested = await registry.run('images', { ...base, provider_options: { size: '2528x3280', quality: 'xhigh' } });
	assert.strictEqual(nested.success, true);
	assert.strictEqual(rec.calls[2].body.size, '2528x3280');
	assert.strictEqual(rec.calls[2].body.quality, 'xhigh');
	const auto = await registry.run('images', { ...base, size: 'auto', quality: 'auto', background: 'auto' });
	assert.strictEqual(auto.success, true);
	assert.deepStrictEqual(Object.keys(rec.calls[3].body).sort(), ['model', 'n', 'output_format', 'prompt']);
	const before = rec.calls.length;
	for (const [name, payload] of [
		['multiple of 16', { ...base, size: '2337x3504' }],
		['long edge', { ...base, size: '4000x4000' }],
		['pixel floor', { ...base, size: '512x512' }],
		['pixel ceiling', { ...base, size: '3840x2400' }],
		['ratio', { ...base, size: '3840x1024' }],
		['not a size', { ...base, size: 'big' }],
		['quality', { ...base, quality: 'ultra' }],
		['background', { ...base, background: 'purple' }],
		['gif', { ...base, output_format: 'image/gif' }],
		['transparent jpeg', { ...base, background: 'transparent', output_format: 'image/jpeg' }],
		['two candidates', { ...base, candidate_count: 2 }],
		['consent missing', { model: MODEL, prompt: 'x', output_format: 'png' }],
		['consent false', { ...base, cloud_upload_confirmed: false }],
		['17 references', { ...base, reference_images: Array.from({ length: 17 }, (_, index) => dataUrl('image/png', index)) }],
	]) {
		const result = await registry.run('images', payload);
		assert.strictEqual(result.success, false, name);
		assert.strictEqual(result.code, 'relay_image_options_unsupported', name);
		assert.strictEqual(result.category, 'validation', name);
	}
	assert.strictEqual(rec.calls.length, before, 'rejected requests never reach the network');
	const withConsentObject = await registry.run('images', { model: MODEL, prompt: 'x', cloud_consent: { confirmed: true } });
	assert.strictEqual(withConsentObject.success, true);
	const referenced = await registry.run('images', { ...base, reference_images: [dataUrl('image/png', 1), dataUrl('image/jpeg', 2), dataUrl('image/png', 3)] });
	assert.strictEqual(referenced.success, true);
	assert.strictEqual(rec.calls[rec.calls.length - 1].url, 'https://x.test/v1/images/edits');
	assert.strictEqual(rec.calls[rec.calls.length - 1].init.body.getAll('image[]').length, 3);
}

async function testCost() {
	const cost = async (usage, references = []) => {
		const { driver } = newDriver(() => fakeResponse(200, okBody({ usage })));
		const result = await driver.images({ prompt: 'x', reference_images: references });
		assert.strictEqual(result.success, true);
		return result.response.provider_details;
	};
	// 200 text * 5 + 1000 image * 8 + 5000 output * 30, per million tokens.
	const edit = await cost({ input_tokens: 1200, output_tokens: 5000, total_tokens: 6200, input_tokens_details: { text_tokens: 200, image_tokens: 1000 } }, [dataUrl('image/png')]);
	assert.strictEqual(edit.estimated_cost_usd, 0.159);
	assert.deepStrictEqual(edit.usage.input_tokens_details, { text_tokens: 200, image_tokens: 1000 });
	// Without a breakdown, text-only input is priced as text.
	const textOnly = await cost({ input_tokens: 100, output_tokens: 1000, total_tokens: 1100 });
	assert.strictEqual(textOnly.estimated_cost_usd, 0.0305);
	// With references and no breakdown the cost is unknown, never zero.
	const unknown = await cost({ input_tokens: 1200, output_tokens: 1000, total_tokens: 2200 }, [dataUrl('image/png')]);
	assert.strictEqual(unknown.estimated_cost_usd, null);
	assert.strictEqual((await cost(undefined)).estimated_cost_usd, null);
	assert.strictEqual((await cost({})).estimated_cost_usd, null);
	assert.strictEqual((await cost({ input_tokens: 'many' })).estimated_cost_usd, null);
	// Input tokens the breakdown does not account for are priced as text: 100+100 text, 100 image.
	assert.strictEqual((await cost({ input_tokens: 300, output_tokens: 0, input_tokens_details: { text_tokens: 100, image_tokens: 100 } }, [dataUrl('image/png')])).estimated_cost_usd, 0.0018);
}

async function testErrors() {
	const missing = createOpenAiApiDriver({ fetch: () => { throw new Error('fetch must not be called'); } });
	const missingResult = await missing.images({ prompt: 'x' });
	assert.strictEqual(missingResult.success, false);
	assert.strictEqual(missingResult.category, 'configuration');
	assert.strictEqual(missingResult.code, 'openai_api_key_missing');

	for (const [status, category, retryable] of [[401, 'configuration', false], [403, 'configuration', false], [400, 'validation', false], [413, 'validation', false], [429, 'rate_limit', true], [500, 'api', true], [503, 'api', true], [404, 'api', false]]) {
		const { driver } = newDriver(() => fakeResponse(status, { error: { message: `Provider said no, key ${KEY} is wrong`, type: 'invalid_request_error' } }, { 'x-request-id': 'req_err' }));
		const result = await driver.images({ prompt: 'x' });
		assert.strictEqual(result.success, false, String(status));
		assert.strictEqual(result.category, category, String(status));
		assert.strictEqual(result.code, 'openai_image_failed', String(status));
		assert.strictEqual(!!result.retryable, retryable, String(status));
		assert.strictEqual(result.details.status, status);
		assert.strictEqual(result.details.provider, 'openai-api');
		assert.strictEqual(result.details.request_id, 'req_err');
		assert.ok(result.message.includes('Provider said no') && result.message.includes('[redacted]'), result.message);
		assertNoKey(result);
	}
	const plain = newDriver(() => fakeResponse(502, '<html>Bad gateway</html>'));
	const plainResult = await plain.driver.images({ prompt: 'x' });
	assert.strictEqual(plainResult.category, 'api');
	assert.strictEqual(plainResult.message, 'OpenAI image request failed with HTTP 502.');

	for (const [name, body] of [
		['no data', { data: [] }],
		['not json', 'not json'],
		['two images', { data: [{ b64_json: PNG_B64 }, { b64_json: PNG_B64 }] }],
		['url only', { data: [{ url: 'https://img.test/a.png' }] }],
		['bad base64', { data: [{ b64_json: '@@@@' }] }],
		['not an image', { data: [{ b64_json: Buffer.from('this is plain text, not an image').toString('base64') }] }],
		['empty', {}],
	]) {
		const { driver } = newDriver(() => fakeResponse(200, body));
		const result = await driver.images({ prompt: 'x' });
		assert.strictEqual(result.success, false, name);
		assert.strictEqual(result.code, 'openai_image_artifact_missing', name);
		assert.strictEqual(result.category, 'api', name);
	}

	const network = newDriver(() => { throw new Error(`socket hang up while sending ${KEY}`); });
	const networkResult = await network.driver.images({ prompt: 'x' });
	assert.strictEqual(networkResult.success, false);
	assert.strictEqual(networkResult.code, 'openai_image_request_failed');
	assert.strictEqual(networkResult.retryable, true);
	assertNoKey(networkResult);

	const timeout = newDriver(() => { const error = new Error('The operation was aborted due to timeout'); error.name = 'TimeoutError'; throw error; });
	const timeoutResult = await timeout.driver.images({ prompt: 'x' });
	assert.strictEqual(timeoutResult.category, 'timeout');
	assert.strictEqual(timeoutResult.code, 'openai_image_timeout');

	const controller = new AbortController();
	controller.abort();
	const cancelled = newDriver();
	const cancelledResult = await cancelled.driver.images({ prompt: 'x' }, { signal: controller.signal });
	assert.strictEqual(cancelledResult.category, 'cancelled');
	assert.strictEqual(cancelled.rec.calls.length, 0);
	const inFlight = new AbortController();
	const aborting = newDriver((url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))));
	const pending = aborting.driver.images({ prompt: 'x' }, { signal: inFlight.signal });
	setImmediate(() => inFlight.abort());
	assert.strictEqual((await pending).category, 'cancelled');

	// The session log never contains the key.
	const logged = [];
	const { driver } = newDriver();
	await driver.images({ prompt: 'x' }, { appendSessionOutput: (stream, text) => logged.push(text) });
	assert.ok(logged.length && !logged.join('').includes(KEY));
}

async function testSunburst26() {
	const { rec, driver } = newDriver();
	const ids = driver.models().map((model) => model.id);
	assert.deepStrictEqual(ids, ['model-relay:openai:gpt-image-2.5-sunburst', 'model-relay:openai:gpt-image-2.6-sunburst']);
	await driver.images({ model: 'model-relay:openai:gpt-image-2.6-sunburst', prompt: 'x' });
	await driver.images({ model: 'model-relay:openai:gpt-image-2.5-sunburst', prompt: 'x' });
	await driver.images({ prompt: 'x' });
	assert.deepStrictEqual(rec.calls.map((call) => JSON.parse(call.init.body).model), ['gpt-image-2.6-sunburst', 'gpt-image-2.5-sunburst', 'gpt-image-2.5-sunburst']);
	assert.ok(rec.calls.every((call) => !('complexity' in JSON.parse(call.init.body))));
	const withComplexity = await driver.images({ model: 'model-relay:openai:gpt-image-2.6-sunburst', prompt: 'x', complexity: 'High' });
	assert.strictEqual(withComplexity.success, true);
	assert.strictEqual(JSON.parse(rec.calls[3].init.body).complexity, 'high');
	assert.strictEqual(withComplexity.response.provider_details.requested_complexity, 'high');
	const before = rec.calls.length;
	assert.strictEqual((await driver.images({ model: 'model-relay:openai:gpt-image-2.6-sunburst', prompt: 'x', complexity: 'extreme' })).code, 'openai_image_complexity_invalid');
	assert.strictEqual((await driver.images({ prompt: 'x', complexity: 'high' })).code, 'openai_image_complexity_invalid');
	assert.strictEqual(rec.calls.length, before);
	const { rec: viaRegistry, registry } = newRegistry();
	await registry.run('images', { model: 'model-relay:openai:gpt-image-2.6-sunburst', prompt: 'x', complexity: 'high', cloud_upload_confirmed: true });
	assert.strictEqual(JSON.parse(viaRegistry.calls[0].init.body).complexity, 'high');
}

(async () => {
	try {
		await testCatalog();
		await testEnvFallback();
		await testGenerations();
		await testResultShape();
		await testEdits();
		await testRegistryValidation();
		await testCost();
		await testErrors();
		await testSunburst26();
		console.log('openai api tests passed');
	} finally {
		for (const [name, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
})().catch((error) => {
	console.error(error);
	process.exit(1);
});

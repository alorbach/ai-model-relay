'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { BLENDER_BOUNDS, BLENDER_PROFILES } = require('../src/relay-settings');
const lines = fs.readFileSync(path.join(__dirname, '../src/status-page/app.js'), 'utf8').split('\n');
function extract(name) {
	const start = lines.findIndex((line) => new RegExp('^\\s*function ' + name + '\\(').test(line));
	assert.ok(start >= 0);
	const indent = /^\s*/.exec(lines[start])[0];
	const end = lines.findIndex((line, index) => index > start && line.trimEnd() === indent + '}');
	assert.ok(end > start);
	return lines.slice(start, end + 1).join('\n');
}
const lastRelaySettingsPayload = { settings: { blender_bounds: BLENDER_BOUNDS } };
const validate = new Function('lastRelaySettingsPayload', extract('relayFieldProblems') + '\nreturn relayFieldProblems;')(lastRelaySettingsPayload);
const limits = Object.fromEntries(Object.entries(BLENDER_PROFILES.balanced.limits).map(([key, value]) => [key, String(value)]));
const errors = (value) => validate({ blender: { profile: 'custom', limits: value } }, 'runtime').errors;
assert.deepStrictEqual(errors(limits), {});
assert.ok(errors({ ...limits, cpu_limit: '0.3' })['blender:cpu_limit']);
assert.ok(errors({ ...limits, max_frames: '3601' })['blender:max_frames']);
assert.ok(errors({ ...limits, max_input_bytes: String(8 * 1024 ** 3), memory_bytes: String(5 * 1024 ** 3) })['blender:memory_bytes']);
assert.ok(errors({ ...limits, max_input_bytes: '' })['blender:max_input_bytes']);
const effectiveMarkup = new Function(extract('blenderEffectiveMarkup') + '\nreturn blenderEffectiveMarkup;')();
assert.match(effectiveMarkup({ timeout_ms: 60000, timeout_cap_ms: 60000, timeout_cap_configured: true, timeout_cap_valid: true }), /effective timeout for saved settings: 60000 ms.*environment cap is 60000 ms/);
assert.match(effectiveMarkup({ timeout_ms: 86400000, timeout_cap_ms: null, timeout_cap_configured: false, timeout_cap_valid: true }), /No environment timeout cap/);
assert.match(effectiveMarkup({ timeout_ms: null, timeout_cap_valid: false }), /Streaming renders are unavailable/);
assert.strictEqual(effectiveMarkup(null), '');

// Storage guidance distinguishes operator-configurable upload defaults from
// the Blender artifact policy and explains when disk space is reclaimed.
const storageMarkup = new Function(extract('blenderStorageMarkup') + '\nreturn blenderStorageMarkup();')();
assert.match(storageMarkup, /separate quotas/);
assert.match(storageMarkup, /Active workers or readers can delay deletion/);
assert.match(storageMarkup, /Python scenes have an additional 256 MiB input limit/);
const sharedMarkup = new Function(extract('blenderStorageMarkup') + '\nreturn blenderStorageMarkup(true);')();
assert.match(sharedMarkup, /upload and artifact payload reservations together/);
assert.match(sharedMarkup, /smaller budget does not delete existing data/);
assert.match(sharedMarkup, /Retention changes apply to new reservations/);
const storageErrors = (storage) => validate({ blender: { storage } }, 'runtime').errors;
assert.deepStrictEqual(storageErrors({ max_total_bytes: 50 * 1024 ** 3, retention_ms: 24 * 3600000 }), {});
assert.ok(storageErrors({ max_total_bytes: 0, retention_ms: 3600000 })['blender-storage:max_total_bytes']);
assert.ok(storageErrors({ max_total_bytes: 4097 * 1024 ** 3, retention_ms: 3600000 })['blender-storage:max_total_bytes']);
assert.ok(storageErrors({ max_total_bytes: 1024 ** 3, retention_ms: 3600001 })['blender-storage:retention_ms']);
assert.ok(storageErrors({ max_total_bytes: 1024 ** 3, retention_ms: 721 * 3600000 })['blender-storage:retention_ms']);

// Storage fields round-trip in their UI units while snapshots retain bytes and milliseconds.
{
	const makeInput = (key, scale, value) => ({ value, getAttribute: (name) => name === 'data-blender-storage' ? key : name === 'data-blender-scale' ? String(scale) : null });
	const budget = makeInput('max_total_bytes', 1024 ** 3, '50');
	const retention = makeInput('retention_ms', 3600000, '24');
	const empty = { querySelectorAll: () => [] };
	const fields = { relayDefaultSettings: empty, providerSettings: empty, relayTokenDefaults: empty, relayRuntimeSettings: { querySelectorAll: (selector) => selector === '[data-blender-storage]' ? [budget, retention] : [] } };
	const document = { getElementById: (id) => id === 'blenderProfile' ? { value: 'balanced' } : null };
	const collect = new Function('fields', 'document', extract('collectRelaySettingsPayload') + '\nreturn collectRelaySettingsPayload;')(fields, document);
	const storage = collect('runtime').blender.storage;
	assert.deepStrictEqual(storage, { max_total_bytes: String(50 * 1024 ** 3), retention_ms: String(24 * 3600000) });
	const restore = new Function('fields', 'document', extract('restoreRelaySection') + '\nreturn restoreRelaySection;')(fields, document);
	restore('runtime', { blender: { storage: { max_total_bytes: String(10 * 1024 ** 3), retention_ms: '' } } });
	assert.strictEqual(budget.value, 10);
	assert.strictEqual(retention.value, '');
}

// Refreshes and saves in the other section must preserve cleared fields, including scaled MiB inputs.
{
	const makeInput = (key, scale) => ({ value: '1', getAttribute: (name) => name === 'data-blender-limit' ? key : (name === 'data-blender-scale' ? String(scale) : null) });
	const frames = makeInput('max_frames', 1);
	const scene = makeInput('max_input_bytes', 1048576);
	const fields = { relayRuntimeSettings: { querySelectorAll: (selector) => selector === '[data-blender-limit]' ? [frames, scene] : [] } };
	const restore = new Function('fields', 'document', extract('restoreRelaySection') + '\nreturn restoreRelaySection;')(fields, { getElementById: () => null });
	restore('runtime', { blender: { limits: { max_frames: '', max_input_bytes: '' } } });
	assert.strictEqual(frames.value, '');
	assert.strictEqual(scene.value, '');
	restore('runtime', { blender: { limits: { max_frames: '250', max_input_bytes: String(256 * 1048576) } } });
	assert.strictEqual(frames.value, 250);
	assert.strictEqual(scene.value, 256);
}

// Switching from an invalid custom value to a preset clears field errors and the save-bar message.
{
	const attrs = { 'data-blender-limit': 'max_frames', 'data-field-key': 'blender:max_frames', 'aria-invalid': 'true' };
	const input = { value: '3601', getAttribute: (key) => attrs[key] || null, setAttribute: (key, value) => { attrs[key] = value; }, removeAttribute: (key) => { delete attrs[key]; } };
	const errorSlot = { textContent: 'Old error', hidden: false, classList: { toggle() {} }, setAttribute() {} };
	const target = { id: 'blenderProfile', value: 'balanced', getAttribute: () => null };
	const document = { getElementById: (id) => id === 'fieldError-blender:max_frames' ? errorSlot : null };
	const fields = { relayRuntimeSettings: { querySelectorAll: () => [input] }, relayRuntimeMessage: { textContent: 'Old error' } };
	const payload = { settings: { blender_bounds: BLENDER_BOUNDS, blender_profiles: BLENDER_PROFILES } };
	let saveText = 'Old error';
	let dirtyUpdates = 0;
	const collect = () => ({ blender: { limits: { ...limits, max_frames: input.value } } });
	const create = new Function('document', 'fields', 'lastRelaySettingsPayload', 'formSnapshots', 'collectRelaySettingsPayload', 'setSaveBarText', 'updateSettingsDirtyState', [extract('relayFieldProblems'), extract('applyFieldErrors'), extract('validateRelaySection'), extract('onRelaySettingsEdited')].join('\n') + '\nreturn onRelaySettingsEdited;');
	const onEdit = create(document, fields, payload, {}, collect, (_section, text) => { saveText = text || 'Unsaved changes'; }, () => { dirtyUpdates++; });
	onEdit({ target }, 'runtime', 'change');
	assert.strictEqual(input.value, 300);
	assert.strictEqual(attrs['aria-invalid'], undefined);
	assert.strictEqual(errorSlot.textContent, '');
	assert.strictEqual(errorSlot.hidden, true);
	assert.strictEqual(saveText, 'Unsaved changes');
	assert.strictEqual(fields.relayRuntimeMessage.textContent, 'Render profile selected');
	assert.strictEqual(dirtyUpdates, 1);
	attrs['aria-invalid'] = 'true';
	errorSlot.textContent = 'Old error';
	errorSlot.hidden = false;
	fields.relayRuntimeMessage.textContent = 'Old error';
	input.value = '250';
	onEdit({ target: input }, 'runtime', 'input');
	assert.strictEqual(attrs['aria-invalid'], undefined);
	assert.strictEqual(errorSlot.hidden, true);
	assert.strictEqual(fields.relayRuntimeMessage.textContent, 'Runtime settings edited');
}
console.log('status Blender settings tests passed');

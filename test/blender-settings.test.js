'use strict';
const assert = require('assert');
const security = require('../src/security');
const settings = require('../src/relay-settings');
const originalRead = security.readState;
const originalUpdate = security.updateState;
let state = {};
try {
  security.readState = () => structuredClone(state);
  security.updateState = mutator => { state = mutator(structuredClone(state)); return state; };
  assert.strictEqual(settings.settings().blender.profile, 'balanced');
  const previousTimeoutCap = process.env.AI_MODEL_RELAY_BLENDER_STREAM_TIMEOUT_MS;
  try {
    process.env.AI_MODEL_RELAY_BLENDER_STREAM_TIMEOUT_MS = '30000';
    assert.strictEqual(settings.publicSettings().blender.limits.timeout_ms, 1800000);
    assert.deepStrictEqual(settings.publicSettings().blender_effective, { timeout_ms: 30000, timeout_cap_ms: 30000, timeout_cap_configured: true, timeout_cap_valid: true });
    delete process.env.AI_MODEL_RELAY_BLENDER_STREAM_TIMEOUT_MS;
    assert.strictEqual(settings.blenderEffectiveTimeout(86400000, undefined).timeout_ms, 86400000);
    assert.strictEqual(settings.publicSettings().blender_effective.timeout_cap_configured, false);
    process.env.AI_MODEL_RELAY_BLENDER_STREAM_TIMEOUT_MS = 'invalid';
    assert.strictEqual(settings.publicSettings().blender_effective.timeout_ms, null);
    assert.strictEqual(settings.publicSettings().blender_effective.timeout_cap_valid, false);
  } finally {
    if (previousTimeoutCap === undefined) delete process.env.AI_MODEL_RELAY_BLENDER_STREAM_TIMEOUT_MS;
    else process.env.AI_MODEL_RELAY_BLENDER_STREAM_TIMEOUT_MS = previousTimeoutCap;
  }
  settings.saveSettings({ defaults: { chat: 'keep-this-model' } });
  const quiet = settings.saveSettings({ blender: { profile: 'quiet' } }).blender;
  assert.strictEqual(quiet.limits.cpu_limit, 1);
  assert.strictEqual(settings.settings().defaults.chat, 'keep-this-model');
  const custom = settings.saveSettings({ blender: { limits: { cpu_limit: 0.25, timeout_ms: 86400000 } } }).blender;
  assert.strictEqual(custom.profile, 'custom');
  assert.strictEqual(custom.limits.cpu_shares, quiet.limits.cpu_shares);
  settings.saveSettings({ runtime: { max_concurrent_jobs: 3 } });
  assert.deepStrictEqual(settings.settings().blender, custom);
  const snapshot = structuredClone(state);
  for (const value of [null, [], { profile: 'unknown' }, { disk_bytes: 50e9 }, { limits: null }, { limits: { cpu_limit: '2' } }, { limits: { cpu_limit: 0.3 } }, { limits: { max_frames: 3601 } }, { limits: { timeout_ms: 86401000 } }, { limits: { nice: -1 } }, { limits: { cpu_threads: 1.5 } }, { limits: { constructor: 1 } }, { limits: { max_input_bytes: 8 * 1024 ** 3 } }]) {
    assert.throws(() => settings.saveSettings({ blender: value }), error => error.code === 'invalid_settings');
    assert.deepStrictEqual(state, snapshot, 'invalid writes are atomic');
  }
  assert.strictEqual(settings.saveSettings({ blender: { profile: 'large' } }).blender.limits.timeout_ms, 86400000);
  assert.strictEqual(settings.settings().blender.limits.max_input_bytes, 8 * 1024 ** 3);
  assert.strictEqual(settings.settings().blender.limits.memory_bytes, 16 * 1024 ** 3);
  const publicValue = settings.publicSettings();
  assert.strictEqual(publicValue.blender_technical_limits.disk_workspace_limit_configurable, true);
  assert.strictEqual(publicValue.blender_technical_limits.max_disk_bytes_per_job, 50 * 1024 ** 3);
  assert.strictEqual(publicValue.blender_technical_limits.artifact_store_max_total_bytes, 50 * 1024 ** 3);
  assert.strictEqual(publicValue.blender_technical_limits.artifact_store_max_owner_bytes, 50 * 1024 ** 3);
  assert.strictEqual(publicValue.blender_technical_limits.upload_and_artifact_quotas_shared, true);
  assert.deepStrictEqual(publicValue.blender.storage, { max_total_bytes: 50 * 1024 ** 3, retention_ms: 86400000 });
  settings.saveSettings({ blender: { storage: { max_total_bytes: 100 * 1024 ** 3, retention_ms: 3600000 } } });
  settings.saveSettings({ blender: { profile: 'quiet' } });
  assert.deepStrictEqual(settings.settings().blender.storage, { max_total_bytes: 100 * 1024 ** 3, retention_ms: 3600000 });
  for (const storage of [null, [], { max_total_bytes: 50e9 }, { retention_ms: 3600001 }, { unknown: 1 }]) {
    assert.throws(() => settings.saveSettings({ blender: { storage } }), error => error.code === 'invalid_settings');
  }
  publicValue.blender_profiles.balanced.limits.cpu_limit = 100;
  assert.strictEqual(settings.publicSettings().blender_profiles.balanced.limits.cpu_limit, 2);
  state.relay.blender = { limits: { cpu_limit: 'corrupted' } };
  assert.strictEqual(settings.settings().blender.profile, 'balanced');
  console.log('Blender settings tests passed');
} finally {
  security.readState = originalRead;
  security.updateState = originalUpdate;
}

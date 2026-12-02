'use strict';
const assert = require('assert');
const { createLocalAsrDriver } = require('../src/backend-registry');
const capabilities = caps => createLocalAsrDriver({ asrStatus: () => caps }).capabilities();

const sandbox = { enabled: true, ready: null, runtime_checked: false, sandbox: true,
  auto_model: 'local-asr:whisper-small', models: ['local-asr', 'local-asr:whisper-small'], model_details: {} };
let result = capabilities(sandbox);
assert.strictEqual(result.ready, null);
assert.strictEqual(result.configured, false);
assert.strictEqual(result.runtime_checked, false);
assert.match(result.diagnostic, /Docker executable.*image.*validation evidence/);
assert(!/Python|Refresh runtime|install a model/.test(result.diagnostic));

result = capabilities({ ...sandbox, model_details: { 'local-asr:whisper-small': { configured: true } } });
assert.strictEqual(result.ready, null);
assert.strictEqual(result.configured, true);
assert.match(result.diagnostic, /operator-supplied validation evidence.*runtime has not been checked/);
assert.match(result.diagnostic, /shared GPU queue/);
assert(!/Python|Refresh runtime/.test(result.diagnostic));

result = capabilities({ ...sandbox, quarantined: true, ready: true });
assert.strictEqual(result.ready, false);
assert.match(result.diagnostic, /quarantined.*operator.*cleanup/);
result = capabilities({ enabled: true, model_migration: true, host_ready: true, quarantined: true });
assert.strictEqual(result.ready, false);
assert.strictEqual(result.quarantined, true);
assert.match(result.diagnostic, /quarantined.*operator.*cleanup/);
const mixedQuarantined = { enabled: true, model_migration: true, host_ready: true, quarantined: true, model_details: { 'local-asr:host': { sandbox: false } } };
assert.strictEqual(createLocalAsrDriver({ asrStatus: () => mixedQuarantined }).selectForRequest({ model: 'local-asr:host' }).available, false);
assert.strictEqual(createLocalAsrDriver({ asrStatus: () => ({ ...mixedQuarantined, quarantined: false }) }).selectForRequest({ model: 'local-asr:host' }).available, true);

result = capabilities({ ...sandbox, ready: true, runtime_checked: true, model_details: { model: { configured: true } } });
assert.strictEqual(result.ready, true);
assert.strictEqual(result.runtime_checked, true);
assert.strictEqual(result.diagnostic, '');

// The original host-runtime status and messages retain their behavior.
for (const ready of [true, false, null]) {
  result = capabilities({ enabled: true, ready, runtime_checked: ready !== null });
  assert.strictEqual(result.ready, ready === true);
  assert.strictEqual(result.sandbox, undefined);
  if (ready === true) assert.strictEqual(result.diagnostic, '');
  else if (ready === false) assert.match(result.diagnostic, /install a model/);
  else assert.match(result.diagnostic, /probe the Python environment/);
}
console.log('ASR driver capability tests passed');

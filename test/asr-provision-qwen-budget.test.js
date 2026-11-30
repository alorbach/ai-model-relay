'use strict';

const assert = require('node:assert/strict');
const { assertAssetBudget } = require('../sandbox/asr/provision-qwen-06b/build-context');
const model = require('../sandbox/asr/provision-qwen-06b/model.lock.json');
const large = require('../sandbox/asr/provision-qwen-06b/model-17b.lock.json');
const wheels = require('../sandbox/asr/provision-qwen-06b/wheel.lock.json');
const worker = require('../sandbox/asr/provision-qwen-06b/worker.lock.json');
const debian = require('../sandbox/asr/provision-whisper-small/debian.lock.json');

const GiB = 1024 ** 3;
const groups = {
  asr: model.asr.files,
  aligner: model.aligner.files,
  license: model.license,
  wheels: wheels.files,
  code: worker.files,
  debs: debian.packages.map(entry => ({ ...entry, file: entry.filename })),
};
assert.equal(assertAssetBudget(groups, 4 * GiB), 4_107_305_974);
assert.equal(assertAssetBudget({ asr: large.files }, 5 * GiB), 4_703_112_789);
assert.throws(() => assertAssetBudget({ asr: large.files }, 4 * GiB), /size budget/);
const extra = { ...groups.asr[0], file: 'excess.safetensors', size: 4 * GiB };
assert.throws(() => assertAssetBudget({ ...groups, extra: [extra] }, 4 * GiB), /size budget/);
assert.throws(() => assertAssetBudget({ asr: [{ ...extra, size: -1 }] }, 4 * GiB), /Invalid locked asset/);
console.log('Qwen exact build-context budget tests passed');

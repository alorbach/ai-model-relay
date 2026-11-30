'use strict';
const assert = require('assert');
const { ownedImageTag, claimImageTag, cleanupImageTags } = require('../scripts/remotion-registry-network-acceptance');
const prefix = 'relay-registry-acceptance-00000000-0000-4000-8000-000000000000';
const tags = ['gateway', 'installer'].map(role => ownedImageTag(prefix, role));
const result = (ok, stdout = '') => ({ ok, stdout: Buffer.from(stdout) });

(async () => {
  const calls = [];
  const emptyEngine = async args => { calls.push(args); return result(true); };
  assert.strictEqual(await claimImageTag(prefix, 'gateway', emptyEngine), tags[0]);
  for (const existing of [result(true, tags[0]), result(false)]) {
    await assert.rejects(claimImageTag(prefix, 'gateway', async () => existing), /preexisting-or-unconfirmed/);
  }
  calls.length = 0;
  const cleaned = await cleanupImageTags(prefix, tags, emptyEngine);
  assert.strictEqual(cleaned.confirmed, true);
  assert.deepStrictEqual(calls.filter(args => args[1] === 'rm'), tags.map(tag => ['image', 'rm', '--no-prune', tag]));
  assert.deepStrictEqual(calls.filter(args => args[1] === 'ls'), tags.map(tag => ['image', 'ls', '--filter', `reference=${tag}`, '--format', '{{.Repository}}:{{.Tag}}']));
  for (const args of calls) for (const argument of args) assert.ok(!['--force', 'prune'].includes(argument) && !argument.startsWith('sha256:'));
  for (const invalid of [['production:latest'], ['sha256:' + 'a'.repeat(64)], [tags[0], tags[0]], [...tags, 'foreign:latest']]) {
    calls.length = 0;
    assert.strictEqual((await cleanupImageTags(prefix, invalid, emptyEngine)).confirmed, false);
    assert.deepStrictEqual(calls, [], 'Invalid ownership must prevent all deletion');
  }
  for (const failure of ['remove', 'inventory', 'remaining']) {
    const cleanedFailure = await cleanupImageTags(prefix, tags, async args => {
      if (failure === 'remove' && args[1] === 'rm') return result(false);
      if (failure === 'inventory' && args[1] === 'ls') return result(false);
      if (failure === 'remaining' && args[1] === 'ls') return result(true, tags[0]);
      return result(true);
    });
    assert.strictEqual(cleanedFailure.confirmed, false, failure);
  }
  assert.throws(() => ownedImageTag('foreign', 'gateway'), /ownership-invalid/);
  assert.throws(() => ownedImageTag(prefix, '../../foreign'), /ownership-invalid/);
  console.log('Owned image-tag claiming, exact-tag cleanup, shared-cache preservation and fail-closed inventory tests passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

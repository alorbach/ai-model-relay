'use strict';

const fs = require('fs');
const { spawnSync } = require('child_process');
const { prepareInstallation } = require('./lock.cjs');

function assertNoShrinkwrap(readNames = fs.readdirSync) {
  if (readNames('.').some(name => name.toLowerCase() === 'npm-shrinkwrap.json')) {
    throw new Error('registry-shrinkwrap-unsupported');
  }
}
function assertExpectedLockHash(actual, expected) {
  if (expected !== undefined && (!/^[a-f0-9]{64}$/.test(expected) || actual !== expected)) throw new Error('registry-lock-mismatch');
}
function install(address) {
  if (process.platform !== 'linux' || process.cwd() !== '/tmp/project') throw new Error('registry-installer-container-required');
  // npm-shrinkwrap.json takes precedence over package-lock.json. Reject it
  // before reading/rebasing the lock, even if this entrypoint is reused.
  assertNoShrinkwrap();
  const prepared = prepareInstallation(fs.readFileSync('package.json', 'utf8'),
    fs.readFileSync('package-lock.json', 'utf8'), address,
    { loopback: process.env.RELAY_REGISTRY_TRANSPORT === 'unix' });
  assertExpectedLockHash(prepared.sourceLockSha256, process.env.RELAY_REGISTRY_SOURCE_LOCK_SHA256);
  // extract_project has already rejected every .npmrc, link, credential file,
  // and node_modules directory. No project process has run at this point.
  fs.writeFileSync('package-lock.json', prepared.lockText, { mode: 0o600 });
  fs.mkdirSync('/tmp/home', { mode: 0o700 });
  // npm rejects the same file loaded at two config levels. Distinct empty,
  // exclusive files also prevent image/project configuration from applying.
  for (const kind of ['user', 'global']) fs.writeFileSync(`/tmp/relay-npm-${kind}rc`, '', { flag: 'wx', mode: 0o600 });
  const result = spawnSync('/usr/local/bin/npm', [
    'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--update-notifier=false',
    '--userconfig=/tmp/relay-npm-userrc', '--globalconfig=/tmp/relay-npm-globalrc', `--cache=/tmp/npm-cache/${prepared.sourceLockSha256}`,
    `--registry=${prepared.origin}/`, '--replace-registry-host=never',
    '--fetch-retries=0', '--fetch-timeout=30000', '--maxsockets=4', '--loglevel=silent',
  ], {
    cwd: '/tmp/project', shell: false, timeout: 480000, killSignal: 'SIGKILL',
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp/home',
      XDG_CACHE_HOME: '/tmp/cache', LANG: 'C.UTF-8' },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  if (result.error || result.signal || result.status !== 0) throw new Error('registry-installation-failed');
  // No untrusted log is sent to the host. The Python entrypoint may export
  // regular-file records to a fresh offline renderer after this process exits.
  process.stdout.write('{"installed":true,"render_handoff":false}\n');
}
if (require.main === module) {
  try { install(process.env.RELAY_REGISTRY_GATEWAY_ADDRESS); }
  catch { process.stderr.write('registry-installer-failed\n'); process.exitCode = 1; }
}
module.exports = { install, assertNoShrinkwrap, assertExpectedLockHash };

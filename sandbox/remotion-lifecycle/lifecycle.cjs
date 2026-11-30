'use strict';

// Runs only inside the offline lifecycle container. No project dependency is
// imported into this trusted driver; npm is an absolute image-owned executable.
const fs = require('fs');
const { spawnSync } = require('child_process');
const CONTRACT = 'npm-rebuild-offline-v1';
// Match installed_project.py, including the footer record.
const MAX_WIRE = 1024 ** 3 + (30000 + 1) * 2048 + Buffer.byteLength('RELAY-REMOTION-FILES-1\n');
function invocation(settings) {
  if (!settings || Object.keys(settings).sort().join(',') !== 'contract,input_sha256,input_size_bytes' ||
      settings.contract !== CONTRACT || typeof settings.input_sha256 !== 'string' || settings.input_sha256.length !== 64 ||
      !/^[a-f0-9]{64}$/.test(settings.input_sha256) ||
      !Number.isSafeInteger(settings.input_size_bytes) || settings.input_size_bytes < 32 || settings.input_size_bytes > MAX_WIRE) throw new Error('lifecycle-settings-invalid');
  return {
    executable: '/usr/local/bin/npm',
    args: ['rebuild', '--offline', '--ignore-scripts=false', '--dangerously-allow-all-scripts', '--foreground-scripts',
      '--bin-links=false', '--audit=false', '--fund=false', '--update-notifier=false', '--loglevel=silent',
      '--userconfig=/tmp/npm-user.rc', '--globalconfig=/tmp/npm-global.rc', '--cache=/tmp/npm-cache',
      '--registry=https://127.0.0.1:9/', '--script-shell=/bin/sh', '--fetch-retries=0', '--fetch-timeout=1000', '--maxsockets=1'],
    options: { cwd: '/tmp/project', shell: false, timeout: 480000, killSignal: 'SIGKILL',
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp/home', XDG_CACHE_HOME: '/tmp/cache', LANG: 'C.UTF-8',
        npm_config_offline: 'true', npm_config_ignore_scripts: 'false', npm_config_registry: 'https://127.0.0.1:9/' },
      stdio: ['ignore', 'ignore', 'ignore'] },
  };
}
function rebuild(settings, dependencies = {}) {
  if (process.platform !== 'linux' || process.cwd() !== '/tmp/project') throw new Error('lifecycle-container-required');
  const call = invocation(settings);
  const write = dependencies.writeFileSync || fs.writeFileSync;
  for (const kind of ['user', 'global']) write(`/tmp/npm-${kind}.rc`, '', { flag: 'wx', mode: 0o600 });
  const result = (dependencies.spawnSync || spawnSync)(call.executable, call.args, call.options);
  if (result.error || result.signal || result.status !== 0) throw new Error('lifecycle-rebuild-failed');
}
if (require.main === module) {
  try { rebuild(JSON.parse(process.env.RELAY_LIFECYCLE_SETTINGS)); }
  catch { process.stderr.write('offline-lifecycle-failed\n'); process.exitCode = 1; }
}
module.exports = { CONTRACT, MAX_WIRE, invocation, rebuild };

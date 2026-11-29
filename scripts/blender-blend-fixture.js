'use strict';
// Explicit operator-only fixture generation, never loaded by the HTTP server.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const docker = process.env.RELAY_SMOKE_DOCKER;
const image = process.env.RELAY_SMOKE_IMAGE;
const output = process.env.RELAY_STREAM_BLEND_INPUT;
if (!path.isAbsolute(docker || '') || !/^sha256:[a-f0-9]{64}$/.test(image || '') || !path.isAbsolute(output || '')) throw new Error('Explicit Docker/image/output required');
const name = 'relay-blender-fixture-' + crypto.randomUUID();
const host = process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
const env = { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) };
const options = { shell: false, windowsHide: true, env, timeout: 60000, maxBuffer: 32 * 1024 ** 2 };
const source = fs.readFileSync(path.join(__dirname, '../sandbox/blender/synthetic-scene.py'), 'utf8') + "\nimport os,shutil\nbpy.ops.wm.save_as_mainfile(filepath='/tmp/scene.blend')\nwith open('/tmp/scene.blend','rb') as source, os.fdopen(3,'wb') as target:\n    shutil.copyfileobj(source,target,65536)\n";
try {
  const result = spawnSync(docker, ['--host', host, 'run', '--rm', '--interactive', '--name', name, '--pull', 'never', '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--cpus', '2', '--memory', '1g', '--memory-swap', '1g', '--pids-limit', '128', '--log-driver', 'none', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=128m,mode=1777', '--entrypoint', '/bin/sh', image, '-c', 'exec 3>&1; exec /opt/blender/blender --background --factory-startup --disable-autoexec --python-exit-code 1 --python-expr "exec(__import__(\'sys\').stdin.read())" 1>&2'], { ...options, input: source });
  if (result.status !== 0 || result.error) throw new Error('Fixture generation failed: ' + String(result.stderr).slice(-2000));
  if (result.stdout.subarray(0, 7).toString() !== 'BLENDER' && result.stdout.subarray(0, 4).toString('hex') !== '28b52ffd') throw new Error('Unexpected .blend header');
  fs.writeFileSync(output, result.stdout, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ fixture: output, size_bytes: result.stdout.length }));
} finally {
  // Explicit daemon removal also covers an interrupted/nonzero fixture process.
  spawnSync(docker, ['--host', host, 'container', 'rm', '--force', name], options);
  const absence = spawnSync(docker, ['--host', host, 'container', 'inspect', name], options);
  if (absence.status === 0 || !/No such (object|container)/i.test(String(absence.stderr))) throw new Error('Fixture container absence unconfirmed');
}

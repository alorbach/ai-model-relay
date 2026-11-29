'use strict';
// Explicit local operator smoke. No production Relay process/configuration changes.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync, spawn } = require('child_process');
const { Readable, Writable } = require('stream');
const { createBlenderSandbox } = require('../src/render-blender-sandbox');
const { validateArtifact } = require('../src/render-blender-integrity');
const docker = process.env.RELAY_SMOKE_DOCKER;
const image = process.env.RELAY_SMOKE_IMAGE;
if (!path.isAbsolute(docker || '') || !/^sha256:[a-f0-9]{64}$/.test(image || '')) throw new Error('Explicit Docker/image required');
const host = process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
const name = 'relay-project-fixture-' + crypto.randomUUID();
const env = { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) };
const fixtureSource = fs.readFileSync(path.join(__dirname, '../sandbox/blender/synthetic-scene.py'), 'utf8') + `
import os, zipfile, shutil
os.makedirs('/tmp/project/scene')
os.makedirs('/tmp/project/assets')
image = bpy.data.images.new('ExternalSmokeTexture', width=8, height=8)
image.generated_color = (0.8, 0.1, 0.02, 1)
image.filepath_raw = '/tmp/project/assets/texture.png'
image.file_format = 'PNG'
image.save()
material.use_nodes = True
texture = material.node_tree.nodes.new('ShaderNodeTexImage')
texture.image = image
material.node_tree.links.new(texture.outputs['Color'], material.node_tree.nodes.get('Principled BSDF').inputs['Base Color'])
image.filepath = '//../assets/texture.png'
bpy.ops.wm.save_as_mainfile(filepath='/tmp/project/scene/main.blend', relative_remap=False)
print('Fixture dependency paths:', bpy.utils.blend_paths(absolute=True, packed=False, local=False), file=__import__('sys').stderr)
with zipfile.ZipFile('/tmp/project.zip', 'w', compression=zipfile.ZIP_DEFLATED) as archive:
    archive.write('/tmp/project/scene/main.blend', 'scene/main.blend')
    archive.write('/tmp/project/assets/texture.png', 'assets/texture.png')
with open('/tmp/project.zip', 'rb') as source, os.fdopen(3, 'wb') as target:
    shutil.copyfileobj(source, target, 65536)
`;
const options = { shell: false, windowsHide: true, env, timeout: 60000, maxBuffer: 32 * 1024 ** 2 };
(async () => {
  let fixture;
  try {
    fixture = spawnSync(docker, ['--host', host, 'run', '--interactive', '--name', name, '--pull', 'never', '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--cpus', '2', '--memory', '1g', '--memory-swap', '1g', '--pids-limit', '128', '--log-driver', 'none', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=128m,mode=1777', '--entrypoint', '/bin/sh', image, '-c', 'exec 3>&1; exec /opt/blender/blender --background --factory-startup --disable-autoexec --python-exit-code 1 --python-expr "exec(__import__(\'sys\').stdin.read())" 1>&2'], { ...options, input: fixtureSource });
    if (fixture.status !== 0 || fixture.error) throw new Error('Fixture generation failed: ' + String(fixture.stderr).slice(-2000));
  } finally {
    spawnSync(docker, ['--host', host, 'container', 'rm', '--force', name], options);
    const absence = spawnSync(docker, ['--host', host, 'container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}'], options);
    if (absence.status !== 0 || String(absence.stdout).trim()) throw new Error('Fixture cleanup unconfirmed');
  }
  const settings = { upload_id: crypto.randomUUID(), input_type: 'project_zip', project_file: 'scene/main.blend', frame_start: 1, frame_end: 1, frame_step: 1, width: 64, height: 64, fps: 30, samples: 1, backend: 'cuda', output_format: 'png_zip' };
  const bytes = fixture.stdout, header = Buffer.alloc(8); header.writeBigUInt64BE(BigInt(bytes.length));
  const parts = [];
  const output = new Writable({ write(chunk, encoding, done) { parts.push(Buffer.from(chunk)); done(); } });
  let diagnostics = '';
  const runner = createBlenderSandbox({ labTrustedPythonOnly: true, dockerExecutable: docker, imageId: image, streamTimeoutMs: 60000,
    spawn(executable, args, options) {
      const child = spawn(executable, args, options);
      // This fixture contains only code/assets generated above, no user input.
      child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk.toString()).slice(-4000); });
      return child;
    } });
  const result = await runner.runStream(settings, {}, Readable.from([header, bytes]), output);
  assert.strictEqual(result.success, true, JSON.stringify(result) + '\n' + String(fixture.stderr).slice(-1500) + '\n' + diagnostics);
  assert.strictEqual(result.termination_confirmed, true);
  const artifact = Buffer.concat(parts);
  await validateArtifact(Readable.from([artifact]), settings);
  console.log(JSON.stringify({ success: true, backend: result.backend, input_bytes: bytes.length, output_bytes: artifact.length, external_texture: true, termination_confirmed: true }));
})().catch(error => { console.error(error); process.exitCode = 1; });

'use strict';

// Prepare and validate an immutable probe candidate without using a GPU.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { tar } = require('./remotion-registry-network-acceptance');

const BASE = 'docker.io/library/node@sha256:e0e989b967dacc279681ed81774b2ce9eeebbb0efb8e0c427573235bebf1eda1';
const HOST = process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
const ROOT = path.join(__dirname, '..', 'sandbox', 'remotion');
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const names = ['package.json', 'package-lock.json', 'bootstrap.py', 'project_zip.py', 'installed_project.py', 'render.cjs', 'gpu.cjs'];
const hash = data => createHash('sha256').update(data).digest('hex');
const executable = process.argv[2];
assert.ok(executable && path.isAbsolute(executable), 'Use the trusted absolute Docker CLI path');
function docker(args, input, timeout = 30000) {
  const response = spawnSync(executable, ['--host', HOST, ...args], {
    input, timeout, encoding: 'utf8', maxBuffer: 256 * 1024, windowsHide: true,
    env: { PATH: process.env.PATH, DOCKER_CONFIG: '/nonexistent', HOME: '/nonexistent', SystemRoot: process.env.SystemRoot },
  });
  if (response.status !== 0 || response.signal || response.error) throw new Error(`Docker ${args.slice(0, 2).join(' ')} failed`);
  return response.stdout.trim();
}

const context = Object.fromEntries(names.map(name => [name, fs.readFileSync(path.join(ROOT, name))]));
const recipe = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
assert.equal(recipe.split('FROM node:24-bookworm-slim').length, 2);
context.Dockerfile = recipe.replace('FROM node:24-bookworm-slim', `FROM ${BASE}`);
const sourceHash = Object.fromEntries(Object.entries(context).map(([name, data]) => [name, hash(data)]));
const id = randomUUID();
const tag = `relay-remotion-operator-probe-${id}:local`;
const container = `relay-remotion-operator-cpu-check-${id}`;
const imageInventory = () => docker(['image', 'ls', '--filter', `reference=${tag}`, '--format', '{{.ID}}']);
const containerInventory = () => docker(['container', 'ls', '--all', '--filter', `name=^/${container}$`, '--format', '{{.ID}}']);
assert.equal(imageInventory(), '');
assert.equal(containerInventory(), '');
docker(['image', 'inspect', '--format', '{{.Id}}', BASE]);
let verified = false;
try {
  docker(['build', '--quiet', '--pull=false', '--tag', tag, '-'], tar(context), 600000);
  const image = docker(['image', 'inspect', '--format', '{{.Id}}', tag]);
  assert.match(image, IMAGE_ID);
  const probe = `
const fs = require('node:fs'), assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
assert.equal(process.getuid(), 10001);
assert.deepEqual(fs.readdirSync('/sys/class/net'), ['lo']);
assert.equal(fs.readFileSync('/proc/net/route', 'utf8').trim().split('\\n').length, 1);
assert.match(fs.readFileSync('/proc/self/status', 'utf8'), /^NoNewPrivs:\\s+1$/m);
assert.match(fs.readFileSync('/proc/self/status', 'utf8'), /^CapEff:\\s+0+$/m);
assert.equal(process.env.NVIDIA_VISIBLE_DEVICES, 'void');
assert.ok(!fs.readdirSync('/dev').some(name => /nvidia|^dri$/.test(name)));
assert.ok(!fs.existsSync('/var/run/docker.sock'));
assert.ok(!Object.keys(process.env).some(key => /TOKEN|PASSWORD|PROXY|AUTH/.test(key)));
const chromium = spawnSync('/usr/bin/chromium', ['--version'], { encoding: 'utf8', timeout: 5000 });
assert.equal(chromium.status, 0);
assert.doesNotThrow(() => require('/opt/relay/gpu.cjs'));
const hashes = Object.fromEntries(${JSON.stringify(names)}.map(name => [name, createHash('sha256').update(fs.readFileSync(name)).digest('hex')]));
process.stdout.write(JSON.stringify({ hashes, node: process.version, chromium: chromium.stdout.trim() }));
`;
  docker(['container', 'create', '--name', container, '--pull', 'never', '--no-healthcheck', '--runtime', 'runc', '--network', 'none',
    '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--cpus', '1', '--memory', '512m',
    '--memory-swap', '512m', '--pids-limit', '64', '--log-driver', 'none', '--tmpfs', '/tmp:rw,nosuid,nodev,size=64m,mode=1777', '--env',
    'NVIDIA_VISIBLE_DEVICES=void', '--entrypoint', '/usr/local/bin/node', image, '-e', probe]);
  const inspect = JSON.parse(docker(['container', 'inspect', container]))[0];
  const host = inspect.HostConfig;
  assert.equal(inspect.Image, image);
  assert.equal(host.Runtime, 'runc');
  assert.equal(host.NetworkMode, 'none');
  assert.equal(host.PidMode, '');
  assert.equal(host.ReadonlyRootfs, true);
  assert.equal(host.Privileged, false);
  assert.deepEqual(host.CapDrop, ['ALL']);
  assert.ok(!host.Binds?.length && !host.Mounts?.length && !inspect.Mounts.length && !host.Devices?.length && !host.DeviceRequests?.length);
  const evidence = JSON.parse(docker(['container', 'start', '--attach', container]));
  assert.deepEqual(evidence.hashes, Object.fromEntries(names.map(name => [name, sourceHash[name]])));
  docker(['container', 'rm', container]);
  assert.equal(containerInventory(), '');
  verified = true;
  console.log(JSON.stringify({
    base_image: BASE, image_id: image, retained_tag: tag, engine: docker(['version', '--format', '{{.Server.Version}}']),
    build_context_sha256: sourceHash, node: evidence.node, chromium: evidence.chromium,
    cpu_boundary_checked: true, cpu_container_absent: true, gpu_requested: false, public_gate: 'closed',
  }, null, 2));
} finally {
  if (containerInventory()) docker(['container', 'rm', '--force', container]);
  if (!verified && imageInventory()) docker(['image', 'rm', '--no-prune', tag]);
}

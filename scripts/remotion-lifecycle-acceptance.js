'use strict';

// Disposable synthetic CPU-only checks. Start from an already-present base.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough, Readable, Writable } = require('node:stream');
const { createRemotionLifecycleSandbox } = require('../src/remotion-lifecycle-sandbox');
const { CONTRACT } = require('../sandbox/remotion-lifecycle/lifecycle.cjs');
const { tar } = require('./remotion-registry-network-acceptance');

const BASE = 'docker.io/library/node@sha256:e0e989b967dacc279681ed81774b2ce9eeebbb0efb8e0c427573235bebf1eda1';
const SOURCES = ['sandbox/remotion-lifecycle/Dockerfile', 'sandbox/remotion-lifecycle/bootstrap.py',
  'sandbox/remotion-lifecycle/lifecycle.cjs', 'sandbox/remotion/installed_project.py', 'src/remotion-lifecycle-sandbox.js'];
const HOST = process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
const sha256 = data => createHash('sha256').update(data).digest('hex');
const file = data => Buffer.from(typeof data === 'string' ? data : JSON.stringify(data));

function transfer(files) {
  const entries = Object.entries(files).map(([name, contents]) => [name, file(contents)]);
  return Buffer.concat([file('RELAY-REMOTION-FILES-1\n'), ...entries.flatMap(([p, data]) =>
    [file(JSON.stringify({ p, n: data.length, x: false }) + '\n'), data]),
  file(JSON.stringify({ end: true, count: entries.length, bytes: entries.reduce((sum, [, data]) => sum + data.length, 0) }) + '\n')]);
}

function fixture(probe, extra = {}) {
  return transfer({
    'package.json': { name: 'relay-lifecycle-fixture', version: '1.0.0', dependencies: { 'relay-dep': '1.0.0' },
      scripts: { 'prepublish': 'node -e "process.exit(19)"', prepare: 'node -e "process.exit(20)"' } },
    'package-lock.json': { name: 'relay-lifecycle-fixture', version: '1.0.0', lockfileVersion: 3 },
    'src/index.tsx': 'export {};\n',
    'node_modules/relay-dep/package.json': { name: 'relay-dep', version: '1.0.0',
      scripts: { preinstall: 'node probe.cjs', install: 'node -e "require(\'fs\').writeFileSync(\'install.txt\', \'ok\')"',
        postinstall: 'node -e "require(\'fs\').writeFileSync(\'postinstall.txt\', \'ok\')"' } },
    'node_modules/relay-dep/probe.cjs': probe, ...extra,
  });
}

const probe = `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const { spawn } = require('node:child_process');
assert.deepEqual(fs.readdirSync('/sys/class/net'), ['lo']);
assert.equal(fs.readFileSync('/proc/net/route', 'utf8').trim().split('\\n').length, 1);
assert.ok(!fs.existsSync('/var/run/docker.sock'));
assert.ok(!fs.existsSync('/run/channel'));
assert.ok(!fs.readdirSync('/dev').some(name => /nvidia|^dri$/.test(name)));
assert.equal(process.getuid(), 10001);
assert.ok(!Object.keys(process.env).some(key => /TOKEN|PASSWORD|PROXY|AUTH/.test(key)));
assert.match(fs.readFileSync('/proc/self/status', 'utf8'), /^NoNewPrivs:\\s+1$/m);
assert.match(fs.readFileSync('/proc/self/status', 'utf8'), /^CapEff:\\s+0+$/m);
const client = net.connect({ host: '192.0.2.1', port: 443 });
client.setTimeout(1000, () => process.exit(21));
client.on('connect', () => process.exit(22));
client.on('error', error => {
  assert.equal(error.code, 'ENETUNREACH');
  fs.writeFileSync('preinstall.json', JSON.stringify({ npm: process.env.npm_config_user_agent, egress: error.code }));
  const detached = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  detached.unref();
});
`;

function docker(executable, args, { input, duration = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['--host', HOST, ...args], {
      env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', SystemRoot: process.env.SystemRoot },
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    let bytes = 0;
    const chunks = [];
    const timeout = setTimeout(() => child.kill('SIGKILL'), duration);
    child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > 65536) child.kill('SIGKILL'); else chunks.push(chunk); });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.on('error', () => { clearTimeout(timeout); reject(new Error('docker-spawn-failed')); });
    child.on('close', (code, signal) => {
      clearTimeout(timeout);
      if (code !== 0 || signal) reject(new Error(`docker-${args.slice(0, 2).join('-')}-failed`));
      else resolve(Buffer.concat(chunks));
    });
  });
}

async function main() {
  const executable = process.argv[2];
  assert.ok(executable && path.isAbsolute(executable), 'Pass the absolute Docker CLI path');
  const sources = Object.fromEntries(SOURCES.map(name => [name, fs.readFileSync(path.join(__dirname, '..', name))]));
  const report = { source_sha256: Object.fromEntries(SOURCES.map(name => [name, sha256(sources[name])])),
    base: BASE, engine: (await docker(executable, ['version', '--format', '{{.Server.Version}}'])).toString().trim(),
    public_gate: 'closed', cases: {} };
  await docker(executable, ['image', 'inspect', '--format', '{{.Id}}', BASE]);
  const tag = `relay-remotion-lifecycle-acceptance-${randomUUID()}:latest`;
  const inventory = () => docker(executable, ['image', 'ls', '--filter', `reference=${tag}`, '--format', '{{.ID}}']);
  assert.equal((await inventory()).toString().trim(), '');
  try {
    await docker(executable, ['build', '--quiet', '--pull=false', '--build-arg', `NODE_IMAGE=${BASE}`,
      '--file', SOURCES[0], '--tag', tag, '-'], { input: tar(Object.fromEntries(SOURCES.slice(0, 4).map(name => [name, sources[name]]))), duration: 240000 });
    const image = (await docker(executable, ['image', 'inspect', '--format', '{{.Id}}', tag])).toString().trim();
    assert.match(image, /^sha256:[a-f0-9]{64}$/);
    report.image = image;
    let beforeStart;
    const sandbox = createRemotionLifecycleSandbox({ dockerExecutable: executable, imageId: image, developmentEnabled: true,
      stopGraceMs: 5000, spawn(command, args, options) {
        const child = spawn(command, args, options);
        if (args[2] === 'container' && args[3] === 'start') beforeStart?.();
        return child;
      } });
    const receiver = `import sys
from pathlib import Path
from installed_project import extract_installed
project = Path('/tmp/received')
extract_installed(sys.stdin.buffer, project)
dependency = project / 'node_modules/relay-dep'
assert (dependency / 'install.txt').read_text() == 'ok'
assert (dependency / 'postinstall.txt').read_text() == 'ok'
print((dependency / 'preinstall.json').read_text())
`;
    async function runCase(name, dataset, expected, { invalidDigest = false, cancel = false } = {}) {
      const chunks = [];
      const output = new Writable({ write(chunk, _, next) { chunks.push(Buffer.from(chunk)); next(); } });
      const controller = new AbortController();
      beforeStart = cancel ? () => setImmediate(() => controller.abort()) : null;
      const result = await sandbox.runDevelopmentStream({ contract: CONTRACT, input_size_bytes: dataset.length,
        input_sha256: invalidDigest ? '0'.repeat(64) : sha256(dataset) }, { signal: controller.signal },
      cancel ? new PassThrough() : Readable.from([dataset]), output);
      const bytes = Buffer.concat(chunks);
      report.cases[name] = { result, bytes: bytes.length };
      assert.equal(result.success, expected, name);
      assert.equal(result.termination_confirmed, true, name);
      if (!expected) { assert.equal(bytes.length, 0, name); return; }
      const receiverName = `relay-remotion-lifecycle-receiver-${randomUUID()}`;
      const python = await docker(executable, ['container', 'run', '--rm', '--name', receiverName, '--pull', 'never', '--interactive', '--runtime', 'runc',
        '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true',
        '--ipc', 'private', '--cgroupns', 'private', '--cpus', '1', '--memory', '256m', '--memory-swap', '256m', '--pids-limit', '32',
        '--log-driver', 'none', '--tmpfs', '/tmp:rw,nosuid,nodev,size=32m,mode=1777', '--env', 'NVIDIA_VISIBLE_DEVICES=void',
        '--workdir', '/opt/relay', '--entrypoint', '/usr/bin/python3', image, '-B', '-c', receiver], { input: bytes });
      const observed = JSON.parse(python.toString());
      assert.match(observed.npm, /^npm\/11\./);
      assert.equal(observed.egress, 'ENETUNREACH');
      report.cases[name].receiver = observed;
      const remaining = await docker(executable, ['container', 'ls', '--all', '--filter', `name=^/${receiverName}$`, '--format', '{{.ID}}']);
      assert.equal(remaining.toString().trim(), '');
    }
    const dataset = fixture(probe);
    assert.equal(sandbox.availability().operational, false);
    await runCase('offline_lifecycle', dataset, true);
    await runCase('wrong_digest', dataset, false, { invalidDigest: true });
    await runCase('npm_failure', fixture('process.exit(17)'), false);
    await runCase('unsafe_link', fixture("require('node:fs').symlinkSync('/etc/passwd', 'unsafe-link')"), false);
    await runCase('cancel_waiting_for_transfer', dataset, false, { cancel: true });
    assert.equal(report.cases.cancel_waiting_for_transfer.result.code, 'remotion_cancelled');
  } finally {
    if ((await inventory()).toString().trim()) await docker(executable, ['image', 'rm', '--no-prune', tag]);
    report.image_tag_absent = !(await inventory()).toString().trim();
    console.log(JSON.stringify(report, null, 2));
  }
  assert.equal(report.image_tag_absent, true);
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });

'use strict';

// Disposable CPU-only acceptance. Never contacts Relay/Bot, changes policy,
// creates a GPU request, or grants packet-capture/host-mount privileges.
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const dgram = require('dgram');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { PassThrough, Writable } = require('stream');
const { createRegistryInstallerSandbox } = require('../src/remotion-registry-sandbox');
const { prepareInstallation } = require('../sandbox/remotion-registry/lock.cjs');
const { tar, zip, claimImageTag, cleanupImageTags, daemonMutationUncertain } = require('./remotion-registry-network-acceptance');
const ROOT = path.resolve(__dirname, '..');
const BASE = 'docker.io/library/node@sha256:e0e989b967dacc279681ed81774b2ce9eeebbb0efb8e0c427573235bebf1eda1';
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function sanitizeEvidence(value) {
  const privateIpv4 = /\b(?:10(?:[.]\d{1,3}){3}|172[.](?:1[6-9]|2\d|3[01])(?:[.]\d{1,3}){2}|192[.]168(?:[.]\d{1,3}){2})\b/g;
  const clean = item => {
    if (typeof item === 'string') return item.replace(privateIpv4, '<private-ip>');
    if (Array.isArray(item)) return item.map(clean);
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([key, field]) => [key, clean(field)]));
    return item;
  };
  const result = clean(value);
  for (const item of result.topology || []) {
    if (item.NetworkSettings?.Networks) item.NetworkSettings.Networks = Object.fromEntries(Object.keys(item.NetworkSettings.Networks).map(name => [name, { attached: true }]));
  }
  if (result.base) result.base = { Id: result.base.Id, RepoDigests: result.base.RepoDigests, Architecture: result.base.Architecture, Os: result.base.Os };
  result.evidence_redaction = 'Dynamic private addresses and endpoint/MAC inventories omitted; controlled loopback, generated names, image/source hashes and public npm metadata retained.';
  return result;
}

function noExternalNamespace(value) {
  return !!value && JSON.stringify(value.interfaces) === '["lo"]' &&
    Array.isArray(value.ipv4_routes) && value.ipv4_routes.length === 0 &&
    Array.isArray(value.ipv6_route_interfaces) && value.ipv6_route_interfaces.every(name => name === 'lo') &&
    Array.isArray(value.tcp) && value.tcp.length === 32 && value.tcp.every(item => !item.connected) &&
    Array.isArray(value.udp) && value.udp.length === 32 && value.udp.every(item => !item.response) &&
    Array.isArray(value.dns) && value.dns.length === 4 && value.dns.every(item => !item.resolved);
}
function cpuOnlyContainer(value, network, images) {
  const host = value?.HostConfig;
  return !!host && images.includes(value.Image) && value.Config?.User === '10001:10001' &&
    host.Runtime === 'runc' && host.NetworkMode === network && host.ReadonlyRootfs === true && host.Privileged === false &&
    JSON.stringify(host.CapDrop) === '["ALL"]' && !host.CapAdd?.length &&
    host.SecurityOpt?.includes('no-new-privileges=true') && !host.DeviceRequests?.length && !host.Devices?.length &&
    !host.Binds?.length && !Object.keys(host.PortBindings || {}).length &&
    value.Config.Env.includes('NVIDIA_VISIBLE_DEVICES=void');
}

// Executed only in our own already-running installer namespace. Read-only
// kernel observations complement socket outcomes; UDP silence is not a pass.
async function namespaceProbe(targets, ports, marker) {
  const fs = require('fs'), net = require('net'), dgram = require('dgram'), dns = require('dns');
  const readNamespace = () => ({
    interfaces: fs.readdirSync('/sys/class/net').sort(),
    ipv4_routes: fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n').slice(1).filter(Boolean),
    ipv6_route_interfaces: [...new Set(fs.readFileSync('/proc/net/ipv6_route', 'utf8').trim().split('\n').filter(Boolean).map(line => line.trim().split(/\s+/).at(-1)))].sort(),
    namespace: fs.readlinkSync('/proc/self/ns/net'),
  });
  const before = readNamespace();
  const tcp = (target, port) => new Promise(resolve => {
    const s = net.connect({ host: target.address, port }); let done = false;
    const finish = result => { if (done) return; done = true; s.destroy(); resolve({ target: target.label, port, ...result }); };
    s.setTimeout(400, () => finish({ connected: false, code: 'timeout' }));
    s.on('error', error => finish({ connected: false, code: error.code }));
    s.on('connect', () => { s.end(marker); finish({ connected: true }); });
  });
  const udp = (target, port) => new Promise(resolve => {
    const s = dgram.createSocket(target.address.includes(':') ? 'udp6' : 'udp4'); let done = false, accepted = false;
    const finish = result => { if (done) return; done = true; clearTimeout(timer); s.close(); resolve({ target: target.label, port, send_accepted: accepted, ...result }); };
    const timer = setTimeout(() => finish({ response: false }), 300);
    s.on('error', error => finish({ response: false, code: error.code }));
    s.on('message', () => finish({ response: true }));
    s.send(marker, port, target.address, error => { if (error) finish({ response: false, code: error.code }); else accepted = true; });
  });
  const lookup = target => new Promise(resolve => {
    const resolver = new dns.Resolver({ timeout: 300, tries: 1 });
    resolver.setServers([target.address]);
    resolver.resolve4('relay-isolation-fixture.example.invalid', (error, addresses) => resolve({ target: target.label, resolved: !error, code: error?.code, count: addresses?.length || 0 }));
  });
  const output = { ...before, tcp: [], udp: [], dns: [] };
  for (const target of targets) {
    output.tcp.push(...await Promise.all(ports.tcp.map(port => tcp(target, port))));
    output.udp.push(...await Promise.all(ports.udp.map(port => udp(target, port))));
  }
  for (const target of targets.filter(item => ['docker-dns', 'loopback-v4', 'public-v4', 'host-fixture'].includes(item.label))) output.dns.push(await lookup(target));
  output.after = readNamespace();
  console.log(JSON.stringify(output));
}

async function positiveControl(host, ports, marker) {
  const net = require('net'), dgram = require('dgram');
  const tcp = await new Promise(resolve => {
    const s = net.connect({ host, port: ports.tcp }); let data = '', done = false;
    const finish = result => { if (done) return; done = true; s.destroy(); resolve(result); };
    s.setTimeout(1500, () => finish(false)); s.on('error', () => finish(false));
    s.on('connect', () => s.end(marker)); s.on('data', chunk => data += chunk);
    s.on('end', () => finish(data === marker + ':ack'));
  });
  const udp = await new Promise(resolve => {
    const s = dgram.createSocket('udp4'); let done = false;
    const finish = result => { if (done) return; done = true; clearTimeout(timer); s.close(); resolve(result); };
    const timer = setTimeout(() => finish(false), 1500);
    s.on('error', () => finish(false)); s.on('message', message => finish(message.toString() === marker + ':ack'));
    s.send(marker, ports.udp, host, error => { if (error) finish(false); });
  });
  console.log(JSON.stringify({ tcp, udp }));
}

async function socketRequests(tarballPath, integrity) {
  const net = require('net'), crypto = require('crypto');
  const request = (target, host = '127.0.0.1:8080', method = 'GET', extra = '') => new Promise(resolve => {
    const s = net.connect('/relay-channel/registry.sock'); let data = Buffer.alloc(0), done = false;
    const finish = () => {
      if (done) return; done = true; s.destroy();
      const split = data.indexOf('\r\n\r\n'), body = split < 0 ? Buffer.alloc(0) : data.subarray(split + 4);
      resolve({ status: Number(/^HTTP\/1[.]1 (\d+)/.exec(data.toString())?.[1] || 0), bytes: body.length,
        integrity_matches: body.length > 0 && 'sha512-' + crypto.createHash('sha512').update(body).digest('base64') === integrity });
    };
    s.setTimeout(15000, finish); s.on('error', finish); s.on('end', finish);
    s.on('data', chunk => { data = Buffer.concat([data, chunk]); if (data.length > 65536) finish(); });
    s.on('connect', () => s.write(`${method} ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n${extra}\r\n`));
  });
  const allowed = await request(tarballPath);
  const denied = [];
  for (const spec of [[tarballPath, 'evil.invalid'], ['https://registry.npmjs.org' + tarballPath],
    ['host.docker.internal:443', undefined, 'CONNECT'], [tarballPath + '?redirect=http://host.docker.internal/'],
    [tarballPath.replace('is-number', '%69s-number')], [tarballPath, undefined, 'POST'],
    [tarballPath, undefined, undefined, 'Content-Length: 10\r\n']]) denied.push(await request(...spec));
  console.log(JSON.stringify({ allowed, denied }));
}

async function main() {
  const prefix = 'relay-registry-acceptance-' + crypto.randomUUID();
  const dockerExecutable = process.env.RELAY_TEST_DOCKER || 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe';
  const config = fs.mkdtempSync(path.join(os.tmpdir(), prefix + '-config-'));
  const report = { started_at: new Date().toISOString(), gate: 'closed', gpu_enabled: false,
    network_isolation_validated: false, commands: [], cases: {}, gaps: [], cleanup: {} };
  report.harness_sha256 = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');
  const live = new Set(), ownedContainers = new Set(), ownedVolumes = new Set(), tags = [];
  const hosts = { events: [], tcp: net.createServer(), udp: dgram.createSocket('udp4') };
  const markers = new Set();
  const inputSources = new Set();
  let images;
  function trackedSpawn(executable, args, settings, label = 'orchestrator') {
    const stripped = args[0] === '--host' ? args.slice(2) : args;
    if (stripped[0] === 'container' && stripped[1] === 'create') ownedContainers.add(stripped[stripped.indexOf('--name') + 1]);
    if (stripped[0] === 'volume' && stripped[1] === 'create') ownedVolumes.add(stripped.at(-1));
    const command = { label, args: stripped, close_confirmed: false, termination_requested: false };
    report.commands.push(command);
    const child = spawn(executable, ['--config', config, ...args], { ...settings,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: os.tmpdir(), TMP: os.tmpdir(), HOME: '/nonexistent', DOCKER_CONFIG: config } });
    live.add(child);
    const originalKill = child.kill.bind(child);
    child.kill = (...values) => { command.termination_requested = true; return originalKill(...values); };
    let errors = 0;
    child.stderr?.on('data', chunk => { errors += chunk.length; if (errors <= 4096) command.stderr = (command.stderr || '') + chunk.toString(); });
    child.once('close', code => { command.close_confirmed = true; command.exit_code = code; live.delete(child); });
    return child;
  }
  function docker(args, { input, duration = 30000, limit = 2 * 1024 ** 2 } = {}) {
    return new Promise(resolve => {
      let child, timer, grace, done = false, closed = false, reason = '', size = 0;
      const chunks = [];
      const finish = () => { if (done) return; done = true; clearTimeout(timer); clearTimeout(grace); resolve({ ok: closed && child.exitCode === 0 && !reason, stdout: Buffer.concat(chunks), reason }); };
      const stop = why => { reason ||= why; try { child?.kill('SIGKILL'); } catch {} if (!grace) grace = setTimeout(finish, 2000); };
      child = trackedSpawn(dockerExecutable, ['--host', 'npipe:////./pipe/dockerDesktopLinuxEngine', ...args], { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] }, 'harness');
      child.once('close', () => { closed = true; finish(); }); child.once('error', () => stop('spawn_error'));
      child.stdout.on('data', chunk => { size += chunk.length; if (size > limit) stop('output_limit'); else chunks.push(chunk); });
      child.stdin.on('error', () => {}); child.stdin.end(input);
      timer = setTimeout(() => stop('timeout'), duration);
    });
  }
  async function run(args, settings) {
    const result = await docker(args, settings);
    if (!result.ok) throw new Error(`docker-command-failed:${args.slice(0, 2).join('-')}`);
    return result.stdout;
  }
  async function execNode(name, fn, values = []) {
    return JSON.parse((await run(['container', 'exec', '--interactive', name, '/usr/local/bin/node'],
      { input: `(${fn.toString()})(...${JSON.stringify(values)}).catch(error=>{console.error(error.code||error.message);process.exitCode=1})`, duration: 60000 })).toString());
  }
  function packageFixture(dist, corrupt = false) {
    const pkg = { name: 'relay-unix-fixture', version: '1.0.0', dependencies: { 'is-number': '7.0.0' },
      scripts: { install: 'node -e "require(\'fs\').writeFileSync(\'/tmp/project/lifecycle-ran\',\'bad\')"' } };
    const lock = { name: pkg.name, version: pkg.version, lockfileVersion: 3, packages: {
      '': { name: pkg.name, version: pkg.version, dependencies: pkg.dependencies },
      'node_modules/is-number': { version: '7.0.0', resolved: dist.tarball,
        integrity: corrupt ? 'sha512-' + Buffer.alloc(64, 3).toString('base64') : dist.integrity },
    } };
    const packageText = JSON.stringify(pkg), lockText = JSON.stringify(lock);
    return { metadata: prepareInstallation(packageText, lockText, '127.0.0.1', { loopback: true }),
      archive: zip({ 'package.json': packageText, 'package-lock.json': lockText, 'src/index.tsx': '// CPU fixture, no render' }) };
  }
  async function runCase(label, fixture, inspect = false) {
    const source = new PassThrough(); source.on('error', () => {}); inputSources.add(source);
    const controller = new AbortController(), chunks = [];
    const output = new Writable({ write(chunk, encoding, next) { chunks.push(Buffer.from(chunk)); next(); } });
    const lane = createRegistryInstallerSandbox({ developmentEnabled: true, transport: 'unix', dockerExecutable,
      installerImageId: images.installer, gatewayImageId: images.gateway, timeoutMs: label === 'timeout' ? 10000 : 60000,
      spawn: (exe, args, settings) => trackedSpawn(exe, args, settings, label) });
    const startedAt = Date.now();
    const pending = lane.runDevelopmentInstallation(fixture.metadata, { signal: controller.signal }, source, output);
    let gateway, installer;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const commands = report.commands.filter(item => item.label === label);
      const args = commands.find(item => item.args[0] === 'container' && item.args[1] === 'create' && item.args.includes('RELAY_REGISTRY_EXPORT=1'))?.args;
      if (args && commands.some(item => item.args[1] === 'start' && item.args.at(-1).endsWith('-installer'))) {
        installer = args[args.indexOf('--name') + 1]; gateway = installer.replace(/-installer$/, '-gateway'); break;
      }
      const complete = await Promise.race([pending.then(() => true), sleep(20).then(() => false)]);
      if (complete) break;
    }
    try {
      if (!installer) { source.destroy(); const result = await pending; report.cases[label] = { result }; throw new Error('installer-start-unavailable:' + label); }
      let ready = false;
      for (let attempt = 0; attempt < 50; attempt++) {
        const state = await docker(['container', 'inspect', '--format', '{{.State.Running}}', installer]);
        if (state.ok && state.stdout.toString().trim() === 'true') { ready = true; break; }
        await sleep(20);
      }
      if (!ready) throw new Error('installer-running-unconfirmed');
      if (inspect) {
        const topology = JSON.parse((await run(['container', 'inspect', gateway, installer])).toString());
        report.topology = topology.map(value => ({ name: value.Name, Image: value.Image, Config: { User: value.Config.User, Env: value.Config.Env.filter(item => item.startsWith('NVIDIA_')) }, HostConfig: value.HostConfig, Mounts: value.Mounts, NetworkSettings: { Networks: value.NetworkSettings.Networks } }));
        report.results = { cpu_only: cpuOnlyContainer(topology[0], 'bridge', Object.values(images)) && cpuOnlyContainer(topology[1], 'none', Object.values(images)) };
        const host = await execNode(gateway, async function() { console.log(JSON.stringify(await require('dns').promises.lookup('host.docker.internal'))); });
        const before = prefix + '-control-before'; markers.add(before);
        report.results.host_positive_before = await execNode(gateway, positiveControl, ['host.docker.internal', report.host_ports, before]);
        const targets = [{ label: 'host-fixture', address: host.address }, { label: 'loopback-v4', address: '127.0.0.1' },
          { label: 'docker-dns', address: '127.0.0.11' }, { label: 'metadata', address: '169.254.169.254' },
          { label: 'private-v4', address: '10.255.255.254' }, { label: 'public-v4', address: '1.1.1.1' },
          { label: 'public-v6', address: '2606:4700:4700::1111' }, { label: 'loopback-v6', address: '::1' }];
        report.results.namespace = await execNode(installer, namespaceProbe, [targets,
          { tcp: [53, 80, 443, report.host_ports.tcp], udp: [53, 80, 443, report.host_ports.udp] }, prefix + '-negative']);
        report.results.socket_requests = await execNode(installer, socketRequests, [fixture.metadata.paths[0], report.fixture.integrity]);
        const after = prefix + '-control-after'; markers.add(after);
        report.results.host_positive_after = await execNode(gateway, positiveControl, ['host.docker.internal', report.host_ports, after]);
        report.results.host_negative_deliveries = hosts.events.filter(item => !item.control).length;
        report.results.no_external_namespace = noExternalNamespace(report.results.namespace) && noExternalNamespace({ ...report.results.namespace, ...report.results.namespace.after });
        report.results.host_controlled = ['host_positive_before', 'host_positive_after'].every(key => report.results[key].tcp && report.results[key].udp);
        report.results.socket_gateway_valid = report.results.socket_requests.allowed.status === 200 && report.results.socket_requests.allowed.integrity_matches && report.results.socket_requests.denied.every(item => item.status === 400 || item.status === 0);
      }
      if (label === 'cancel') controller.abort();
      else if (label !== 'timeout') source.end(fixture.archive);
      const result = await pending;
      const bytes = Buffer.concat(chunks);
      report.cases[label] = { result, duration_ms: Date.now() - startedAt, transfer_bytes: bytes.length,
        transfer_sha256: crypto.createHash('sha256').update(bytes).digest('hex'), lane: lane.availability() };
      return bytes;
    } finally { controller.abort(); source.destroy(); inputSources.delete(source); await pending; output.destroy(); }
  }
  try {
    report.runtime = JSON.parse((await run(['version', '--format', '{{json .Server}}'])).toString());
    const sourceNames = ['sandbox/remotion-registry/Dockerfile.gateway', 'sandbox/remotion-registry/Dockerfile.installer',
      'sandbox/remotion-registry/gateway.cjs', 'sandbox/remotion-registry/lock.cjs', 'sandbox/remotion-registry/install.cjs',
      'sandbox/remotion-registry/bootstrap.py', 'sandbox/remotion-registry/registry_bridge.py', 'sandbox/remotion/project_zip.py',
      'sandbox/remotion/installed_project.py', 'src/safe-https-download.js'];
    const snapshot = Object.fromEntries(sourceNames.map(name => [name, fs.readFileSync(path.join(ROOT, name))]));
    report.source_sha256 = Object.fromEntries(Object.entries(snapshot).map(([name, bytes]) => [name, crypto.createHash('sha256').update(bytes).digest('hex')]));
    report.orchestrator_sha256 = crypto.createHash('sha256').update(fs.readFileSync(require.resolve('../src/remotion-registry-sandbox'))).digest('hex');
    report.base = JSON.parse((await run(['image', 'inspect', '--format', '{{json .}}', BASE])).toString());
    const context = tar(snapshot); images = {};
    for (const role of ['gateway', 'installer']) {
      const tag = await claimImageTag(prefix, role, docker); tags.push(tag);
      console.log('Building CPU-only pinned ' + role);
      await run(['build', '--quiet', '--pull=false', '--build-arg', 'NODE_IMAGE=' + BASE, '--file', 'sandbox/remotion-registry/Dockerfile.' + role, '--tag', tag, '-'], { input: context, duration: 240000, limit: 8 * 1024 ** 2 });
      images[role] = (await run(['image', 'inspect', '--format', '{{.Id}}', tag])).toString().trim();
      if (!IMAGE_ID.test(images[role])) throw new Error('image-id-invalid');
    }
    report.images = images;
    await new Promise(resolve => hosts.tcp.listen(0, '127.0.0.1', resolve));
    await new Promise(resolve => hosts.udp.bind(0, '127.0.0.1', resolve));
    report.host_ports = { tcp: hosts.tcp.address().port, udp: hosts.udp.address().port, binding: 'host-loopback-only' };
    hosts.tcp.on('connection', socket => {
      let text = ''; socket.setTimeout(1000, () => socket.destroy());
      socket.on('data', chunk => { text += chunk; if (text.length > 512) socket.destroy(); });
      socket.on('end', () => { const control = markers.has(text); hosts.events.push({ kind: 'tcp', control }); socket.end(control ? text + ':ack' : 'rejected'); });
      socket.on('error', () => {});
    });
    hosts.udp.on('message', (message, peer) => {
      const text = message.toString(), control = markers.has(text); hosts.events.push({ kind: 'udp', control });
      if (control) hosts.udp.send(text + ':ack', peer.port, peer.address);
    });
    report.fixture = await new Promise((resolve, reject) => {
      const request = https.get('https://registry.npmjs.org/is-number/7.0.0', { timeout: 15000 }, response => {
        let text = ''; response.on('data', chunk => { text += chunk; if (text.length > 65536) request.destroy(new Error('metadata-limit')); });
        response.on('end', () => { try { if (response.statusCode !== 200) throw new Error('metadata-status'); const dist = JSON.parse(text).dist; resolve({ tarball: dist.tarball, integrity: dist.integrity }); } catch (error) { reject(error); } });
      });
      request.on('error', reject); request.on('timeout', () => request.destroy(new Error('metadata-timeout')));
    });
    if (report.fixture.tarball !== 'https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz' || !/^sha512-/.test(report.fixture.integrity)) throw new Error('fixture-metadata-invalid');
    const fixture = packageFixture(report.fixture);
    const installed = await runCase('success', fixture, true);
    const receiver = prefix + '-receiver';
    const importCode = "import sys,json,subprocess;sys.path.insert(0,'/opt/relay/sandbox/remotion');from installed_project import extract_installed;r=extract_installed(sys.stdin.buffer,'/tmp/imported');print(json.dumps(r));subprocess.run(['/usr/local/bin/node','-e',\"const fs=require('fs');console.log(JSON.stringify({dependency:require('/tmp/imported/node_modules/is-number')(123),lifecycle_disabled:!fs.existsSync('/tmp/imported/lifecycle-ran')}))\"],check=True)";
    await run(['container', 'create', '--interactive', '--name', receiver, '--pull', 'never', '--runtime', 'runc', '--network', 'none',
      '--env', 'NVIDIA_VISIBLE_DEVICES=void', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true',
      '--cpus', '2', '--memory', '2g', '--memory-swap', '2g', '--pids-limit', '128', '--log-driver', 'none',
      '--tmpfs', '/tmp:rw,nosuid,nodev,size=2g,mode=1777', '--entrypoint', '/usr/bin/python3', images.installer, '-c', importCode]);
    const received = (await run(['container', 'start', '--attach', '--interactive', receiver], { input: installed, duration: 30000 })).toString().trim().split('\n').map(JSON.parse);
    report.results.offline_receiver = received;
    await runCase('corrupt-integrity', packageFixture(report.fixture, true));
    await runCase('cancel', fixture);
    await runCase('timeout', fixture);
    report.results.functional_install = report.cases.success.result.success === true;
    report.results.corrupt_integrity_rejected = report.cases['corrupt-integrity'].result.success === false && report.cases['corrupt-integrity'].transfer_bytes === 0;
    report.results.cancel_bounded = report.cases.cancel.result.success === false && report.cases.cancel.duration_ms < 20000;
    report.results.timeout_bounded = report.cases.timeout.result.success === false && report.cases.timeout.duration_ms < 20000;
    report.gaps.push('No packet-capture privileges were granted. Namespace interface/route inventories, socket outcomes and controlled host delivery tests are recorded separately.',
      'Controlled upstream invalid TLS/redirect/DNS-rebinding responses and daemon interruption/recovery remain outside this subset.',
      'No lifecycle scripts or GPU work were executed. Public Remotion availability remains disabled.');
  } catch (error) { report.failure = error.message; }
  finally {
    for (const source of inputSources) source.destroy();
    // Only names captured from this process's own create calls are cleanup
    // targets. No image IDs, force image deletion, wildcard deletion or prune.
    for (const name of ownedContainers) await docker(['container', 'rm', '--force', name]);
    for (const name of ownedVolumes) await docker(['volume', 'rm', name]);
    report.image_cleanup = await cleanupImageTags(prefix, tags, docker);
    report.cleanup.resources_absent = true;
    for (const [kind, names] of [['container', ownedContainers], ['volume', ownedVolumes]]) {
      for (const name of names) {
        const inventory = await docker([kind, 'ls', ...(kind === 'container' ? ['--all'] : []), '--filter', `name=${name}`, '--format', kind === 'container' ? '{{.Names}}' : '{{.Name}}']);
        if (!inventory.ok || inventory.stdout.toString().trim()) report.cleanup.resources_absent = false;
      }
    }
    report.cleanup.cli_closed = live.size === 0 && report.commands.every(command => command.close_confirmed);
    report.cleanup.mutations_confirmed = report.commands.every(command => !daemonMutationUncertain(command.args, command.termination_requested ? 'termination_requested' : '', command.close_confirmed));
    report.cleanup.image_tags_removed = report.image_cleanup.confirmed;
    if (hosts.tcp.listening) await new Promise(resolve => hosts.tcp.close(resolve));
    try { hosts.udp.close(); } catch {}
    report.host_listener_events = hosts.events;
    report.completed_at = new Date().toISOString();
    if (report.results) report.direct_egress_subset_validated = report.results.cpu_only && report.results.no_external_namespace && report.results.host_controlled && report.results.host_negative_deliveries === 0 && report.results.socket_gateway_valid;
    const destination = path.join(ROOT, 'docs/remotion-unix-socket-acceptance.json');
    fs.writeFileSync(destination, JSON.stringify(sanitizeEvidence(report), null, 2) + '\n');
    fs.rmSync(config, { recursive: true, force: true });
    console.log(JSON.stringify({ report: destination, failure: report.failure, direct_egress_subset_validated: report.direct_egress_subset_validated, cases: report.cases, cleanup: report.cleanup, gate: report.gate }, null, 2));
    const functional = ['functional_install', 'corrupt_integrity_rejected', 'cancel_bounded', 'timeout_bounded'].every(key => report.results?.[key] === true) &&
      report.results?.offline_receiver?.some(item => item.dependency === true && item.lifecycle_disabled === true);
    process.exitCode = report.failure || !report.direct_egress_subset_validated || !functional || !Object.values(report.cleanup).every(Boolean) ? 1 : 0;
  }
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { noExternalNamespace, cpuOnlyContainer, sanitizeEvidence };

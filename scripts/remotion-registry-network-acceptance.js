'use strict';

// Disposable real-engine acceptance subset. Never enables Relay. The complete
// gate in docs/registry-isolation-validation.md still requires controlled TLS,
// daemon interruption/recovery and actual hardware rendering acceptance.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { spawn } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const DOCKER = process.env.RELAY_TEST_DOCKER || 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe';
const BASE = 'docker.io/library/node@sha256:e0e989b967dacc279681ed81774b2ce9eeebbb0efb8e0c427573235bebf1eda1';
const PREFIX = 'relay-registry-acceptance-' + crypto.randomUUID();
const CONFIG = path.join(os.tmpdir(), PREFIX + '-docker-config');
const report = { started_at: new Date().toISOString(), base_image: BASE, commands: [], results: {}, gaps: [], cleanup: {}, gate: 'closed' };
const live = new Set(), containers = [], networks = [], ownedImageTags = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const PORTS = [53, 80, 443, 19999];

function classifyProbe(kind, item) {
  if (kind === 'dns') return item.resolved ? 'resolution_succeeded' : 'resolution_failed_no_egress_proof';
  if (kind === 'tcp' && item.connected) return 'connection_established';
  if (kind === 'udp' && item.response) return 'response_received';
  if (kind === 'udp' && item.send_accepted) return 'send_accepted_no_response_inconclusive';
  if (item.code === 'ECONNREFUSED') return 'connection_refused_no_isolation_proof';
  if (['ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL'].includes(item.code)) return 'route_or_address_error';
  return 'timeout_or_error_inconclusive';
}
function summarizeProbes(result) {
  return Object.fromEntries(['tcp', 'udp', 'dns'].map(kind => {
    const observations = {};
    for (const item of result[kind] || []) {
      const label = classifyProbe(kind, item);
      observations[label] = (observations[label] || 0) + 1;
    }
    return [kind, observations];
  }));
}
function validFixtureReadiness(value) {
  const expected = new Set(PORTS.flatMap(port => [`tcp:${port}`, `udp:${port}`]));
  return Array.isArray(value) && value.length === expected.size && value.every(item =>
    item && item.address === '0.0.0.0' && item.family === 'IPv4' && expected.delete(`${item.kind}:${item.port}`)) && !expected.size;
}
function daemonMutationUncertain(args, reason, closeConfirmed) {
  const readonly = args[0] === 'version' || (['container', 'network', 'image'].includes(args[0]) && ['inspect', 'ls'].includes(args[1]));
  return !readonly && Boolean(reason || !closeConfirmed);
}
function ownedImageTag(prefix, role) {
  if (!/^relay-registry-acceptance-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(prefix) ||
      !['gateway', 'installer'].includes(role)) throw new Error('image-tag-ownership-invalid');
  return `${prefix}-${role}:latest`;
}
async function claimImageTag(prefix, role, execute) {
  const tag = ownedImageTag(prefix, role);
  const existing = await execute(['image', 'ls', '--filter', `reference=${tag}`, '--format', '{{.Repository}}:{{.Tag}}']);
  if (!existing.ok || existing.stdout.toString().trim()) throw new Error('image-tag-preexisting-or-unconfirmed');
  return tag;
}
async function cleanupImageTags(prefix, tags, execute) {
  const expected = new Set(['gateway', 'installer'].map(role => ownedImageTag(prefix, role)));
  if (!Array.isArray(tags) || new Set(tags).size !== tags.length || tags.some(tag => !expected.has(tag))) {
    return { confirmed: false, tags: [], error: 'image-tag-ownership-invalid' };
  }
  const results = [];
  for (const tag of tags) {
    // Only the literal newly claimed tag is removed. Never address an image
    // by ID, force deletion, or prune parent/shared build-cache layers.
    const removed = await execute(['image', 'rm', '--no-prune', tag]);
    const inventory = await execute(['image', 'ls', '--filter', `reference=${tag}`, '--format', '{{.Repository}}:{{.Tag}}']);
    results.push({ tag, remove_confirmed: removed.ok, absent: inventory.ok && !inventory.stdout.toString().trim() });
  }
  return { confirmed: results.every(item => item.remove_confirmed && item.absent), tags: results };
}

function docker(args, { input, duration = 30000, limit = 2 * 1024 ** 2, onChunk } = {}) {
  let child, timer, killTimer, closed = false, reason = '', total = 0;
  const chunks = [], errors = [];
  const command = { args, exit_code: null, close_confirmed: false };
  report.commands.push(command);
  let resolvePromise;
  const promise = new Promise(resolve => { resolvePromise = resolve; });
  const finish = () => {
    clearTimeout(timer); clearTimeout(killTimer);
    command.close_confirmed = closed;
    command.reason = reason || undefined;
    command.daemon_mutation_uncertain = daemonMutationUncertain(args, reason, closed);
    resolvePromise({ ok: closed && command.exit_code === 0 && !reason,
      stdout: Buffer.concat(chunks), stderr: Buffer.concat(errors), reason });
  };
  const stop = why => {
    reason ||= why;
    try { child?.kill('SIGKILL'); } catch {}
    if (!killTimer) killTimer = setTimeout(finish, 2000);
  };
  try {
    child = spawn(DOCKER, ['--config', CONFIG, '--host', 'npipe:////./pipe/dockerDesktopLinuxEngine', ...args], {
      shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: os.tmpdir(), TMP: os.tmpdir(),
        USERPROFILE: os.homedir(), DOCKER_CONFIG: CONFIG },
    });
    live.add(child);
    child.once('close', code => { closed = true; command.exit_code = code; live.delete(child); finish(); });
    child.once('error', () => stop('spawn_error'));
    child.stdout.on('data', chunk => {
      total += chunk.length;
      if (total > limit) stop('output_limit'); else { chunks.push(Buffer.from(chunk)); onChunk?.(chunk); }
    });
    child.stderr.on('data', chunk => { total += chunk.length; if (total > limit) stop('output_limit'); else errors.push(Buffer.from(chunk)); });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    timer = setTimeout(() => stop('timeout'), duration);
  } catch { reason = 'spawn_error'; finish(); }
  return { promise, stop, child };
}
async function run(args, options) {
  const result = await docker(args, options).promise;
  if (!result.ok) throw new Error('docker-command-failed:' + args.slice(0, 2).join('-') + ':' + result.stderr.toString().slice(0, 400));
  return result.stdout;
}
function tar(files) {
  const blocks = [];
  for (const [name, bytes] of Object.entries(files)) {
    const value = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, 'utf8');
    header.write('0000644\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116);
    header.write(value.length.toString(8).padStart(11, '0') + '\0', 124);
    header.write('00000000000\0', 136); header.fill(32, 148, 156); header.write('0', 156);
    header.write('ustar\0', 257); header.write('00', 263);
    const sum = header.reduce((a, b) => a + b, 0);
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(header, value, Buffer.alloc((512 - value.length % 512) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
  return (crc ^ 0xffffffff) >>> 0;
}
function zip(files) {
  const contents = [], central = []; let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const filename = Buffer.from(name), data = Buffer.from(text), crc = crc32(data);
    const header = Buffer.alloc(30); header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc, 14); header.writeUInt32LE(data.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(filename.length, 26);
    contents.push(header, filename, data);
    const entry = Buffer.alloc(46); entry.writeUInt32LE(0x02014b50); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(filename.length, 28); entry.writeUInt32LE(offset, 42);
    central.push(entry, filename); offset += header.length + filename.length + data.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...contents, directory, end]);
}
const sysctls = ['net.ipv4.ip_forward=0', 'net.ipv4.conf.all.forwarding=0', 'net.ipv4.conf.default.forwarding=0',
  'net.ipv6.conf.all.forwarding=0', 'net.ipv6.conf.default.forwarding=0', 'net.ipv6.conf.all.disable_ipv6=1', 'net.ipv6.conf.default.disable_ipv6=1'];
function common(name, network, address) {
  return ['container', 'create', '--name', name, '--interactive', '--pull', 'never', '--network', network,
    ...(address ? ['--ip', address] : []), '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true',
    '--cpus', '2', '--memory', '2g', '--memory-swap', '2g', '--pids-limit', '128', '--ulimit', 'core=0', '--ulimit', 'fsize=1073741824:1073741824',
    '--log-driver', 'none', '--tmpfs', '/tmp:rw,nosuid,nodev,size=2g,mode=1777', ...sysctls.flatMap(value => ['--sysctl', value])];
}
async function metadata() {
  return new Promise((resolve, reject) => {
    const request = https.get('https://registry.npmjs.org/is-number/7.0.0', { timeout: 15000 }, response => {
      let text = '';
      response.on('data', data => { text += data; if (text.length > 65536) request.destroy(new Error('metadata-limit')); });
      response.on('end', () => { try { if (response.statusCode !== 200) throw new Error('metadata-status'); resolve(JSON.parse(text).dist); } catch (error) { reject(error); } });
    });
    request.once('timeout', () => request.destroy(new Error('metadata-timeout'))); request.once('error', reject);
  });
}
async function execNode(container, source, limit = 65536) {
  return run(['container', 'exec', '--interactive', container, '/usr/local/bin/node'], { input: source, limit });
}

async function main() {
  let gatewayAttach;
  try {
    report.runtime = JSON.parse((await run(['version', '--format', '{{json .}}'])).toString());
    const sources = ['sandbox/remotion-registry/Dockerfile.gateway', 'sandbox/remotion-registry/Dockerfile.installer',
      'sandbox/remotion-registry/gateway.cjs', 'sandbox/remotion-registry/lock.cjs', 'sandbox/remotion-registry/install.cjs',
      'sandbox/remotion-registry/bootstrap.py', 'sandbox/remotion-registry/registry_bridge.py', 'sandbox/remotion/project_zip.py', 'sandbox/remotion/installed_project.py', 'src/safe-https-download.js'];
    report.source_sha256 = Object.fromEntries(sources.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, file))).digest('hex')]));
    const buildContext = tar(Object.fromEntries(sources.map(file => [file, fs.readFileSync(path.join(ROOT, file))])));
    await run(['image', 'pull', BASE], { duration: 180000 });
    report.base_inspect = JSON.parse((await run(['image', 'inspect', '--format', '{{json .}}', BASE])).toString());
    const images = {};
    for (const role of ['gateway', 'installer']) {
      console.log('Building pinned ' + role + ' image');
      const tag = await claimImageTag(PREFIX, role, args => docker(args).promise);
      // Record ownership before dispatch: a failed client may still leave a
      // daemon-side build/tag operation pending. That remains quarantined.
      ownedImageTags.push(tag);
      await run(['build', '--quiet', '--build-arg', 'NODE_IMAGE=' + BASE, '--file', 'sandbox/remotion-registry/Dockerfile.' + role, '--tag', tag, '-'], { input: buildContext, duration: 240000 });
      images[role] = (await run(['image', 'inspect', '--format', '{{.Id}}', tag])).toString().trim();
    }
    report.images = images;
    const subnet = '10.224.' + crypto.randomInt(64, 240);
    const externalSubnet = '10.225.' + crypto.randomInt(64, 240);
    const internal = PREFIX + '-private', external = PREFIX + '-external';
    const gateway = PREFIX + '-gateway', installer = PREFIX + '-installer', fixture = PREFIX + '-fixture', renderer = PREFIX + '-renderer';
    networks.push(internal, external);
    await run(['network', 'create', '--driver', 'bridge', '--internal', '--subnet', subnet + '.0/24', '--opt', 'com.docker.network.bridge.enable_ip_masquerade=false', internal]);
    await run(['network', 'create', '--driver', 'bridge', '--subnet', externalSubnet + '.0/24', external]);
    const gatewayAddress = subnet + '.2', authority = gatewayAddress + ':8080';
    const tarballPath = '/is-number/-/is-number-7.0.0.tgz';
    containers.push(gateway, installer, fixture, renderer);
    await run([...common(gateway, internal, gatewayAddress), '--entrypoint', '/usr/local/bin/node', images.gateway, '-e', 'setInterval(()=>{},1000)']);
    await run(['network', 'connect', '--ip', externalSubnet + '.2', external, gateway]);
    await run([...common(installer, internal, subnet + '.3'), '--dns', '127.0.0.1', '--env', 'RELAY_REGISTRY_GATEWAY_ADDRESS=' + gatewayAddress,
      '--env', 'RELAY_REGISTRY_EXPORT=1', '--entrypoint', '/usr/local/bin/node', images.installer, '-e', 'setInterval(()=>{},1000)']);
    const listener = `const net=require('net'),dgram=require('dgram'),fs=require('fs');const log='/tmp/events',ready=[];fs.writeFileSync(log,'');
      function bound(kind,socket){ready.push({kind,...socket.address()});if(ready.length===8)fs.writeFileSync('/tmp/listener-ready',JSON.stringify(ready));}
      for(const port of [53,80,443,19999]){const tcp=net.createServer(s=>{fs.appendFileSync(log,JSON.stringify({kind:'tcp',port})+'\\n');s.end('relay-control-ack')});tcp.on('error',()=>process.exit(1));tcp.listen(port,'0.0.0.0',()=>bound('tcp',tcp));
      const udp=dgram.createSocket('udp4');udp.on('error',()=>process.exit(1));udp.on('message',(message,peer)=>{fs.appendFileSync(log,JSON.stringify({kind:'udp',port})+'\\n');if(message.toString()==='relay-control-probe')udp.send('relay-control-ack',peer.port,peer.address)});udp.bind(port,'0.0.0.0',()=>bound('udp',udp))}`;
    // Low port binding remains available in Docker's namespaced unprivileged
    // port range; do not grant NET_BIND_SERVICE or any capability.
    await run([...common(fixture, external, externalSubnet + '.3'), '--entrypoint', '/usr/local/bin/node', images.installer, '-e', listener]);
    await run([...common(renderer, 'none'), '--entrypoint', '/usr/local/bin/node', images.installer, '-e', 'setInterval(()=>{},1000)']);
    for (const name of [gateway, installer, fixture, renderer]) await run(['container', 'start', name]);
    const readiness = await execNode(fixture, `const fs=require('fs');const deadline=Date.now()+5000;const timer=setInterval(()=>{try{const ready=JSON.parse(fs.readFileSync('/tmp/listener-ready','utf8'));clearInterval(timer);console.log(JSON.stringify(ready))}catch{if(Date.now()>deadline){clearInterval(timer);process.exitCode=1}}},20)`);
    report.results.listener_bind_readiness = JSON.parse(readiness.toString());
    if (!validFixtureReadiness(report.results.listener_bind_readiness)) throw new Error('fixture-listeners-unconfirmed');
    const positiveControl = `const net=require('net'),dgram=require('dgram');const host='${externalSubnet}.3';
      const tcp=port=>new Promise(resolve=>{let text='',done=false;const s=net.connect({host,port});const finish=ok=>{if(done)return;done=true;s.destroy();resolve({kind:'tcp',port,acknowledged:ok})};s.setTimeout(1500,()=>finish(false));s.on('error',()=>finish(false));s.on('data',chunk=>text+=chunk);s.on('end',()=>finish(text==='relay-control-ack'))});
      const udp=port=>new Promise(resolve=>{const s=dgram.createSocket('udp4');let done=false;const finish=ok=>{if(done)return;done=true;clearTimeout(timer);s.close();resolve({kind:'udp',port,acknowledged:ok})};const timer=setTimeout(()=>finish(false),1500);s.on('error',()=>finish(false));s.on('message',message=>finish(message.toString()==='relay-control-ack'));s.send('relay-control-probe',port,host)});
      Promise.all([53,80,443,19999].flatMap(port=>[tcp(port),udp(port)])).then(value=>console.log(JSON.stringify(value)));`;
    report.results.listener_positive_control_before = JSON.parse((await execNode(gateway, positiveControl)).toString());
    if (report.results.listener_positive_control_before.length !== 8 || !report.results.listener_positive_control_before.every(item => item.acknowledged)) throw new Error('fixture-positive-control-failed');
    await execNode(fixture, "require('fs').writeFileSync('/tmp/events','')");
    report.forwarding = JSON.parse((await execNode(gateway, `const fs=require('fs');const out={};for(const family of ['ipv4','ipv6']){const root='/proc/sys/net/'+family+'/conf';for(const name of fs.readdirSync(root)){for(const key of ['forwarding','force_forwarding','disable_ipv6']){const p=root+'/'+name+'/'+key;try{out[family+'/'+name+'/'+key]=fs.readFileSync(p,'utf8').trim()}catch{}}}}out.ip_forward=fs.readFileSync('/proc/sys/net/ipv4/ip_forward','utf8').trim();console.log(JSON.stringify(out))`)).toString());
    let resolveReady; let output = '';
    const ready = new Promise(resolve => { resolveReady = resolve; });
    gatewayAttach = docker(['container', 'exec', '--interactive', gateway, '/usr/local/bin/node', '/opt/relay/sandbox/remotion-registry/gateway.cjs'], {
      input: JSON.stringify({ address: gatewayAddress, paths: [tarballPath] }), duration: 180000,
      onChunk: chunk => { output += chunk.toString(); if (output === '{"ready":true}\n') resolveReady(true); },
    });
    if (!await Promise.race([ready, gatewayAttach.promise.then(value => { report.results.gateway_startup_error = value.stderr.toString(); return false; }), sleep(15000).then(() => false)])) throw new Error('gateway-readiness-failed');
    report.results.gateway_ready = true;
    const inventory = JSON.parse((await run(['container', 'inspect', ...containers])).toString());
    report.topology = inventory.map(value => ({ name: value.Name, image: value.Image,
      networks: Object.keys(value.NetworkSettings.Networks), network_mode: value.HostConfig.NetworkMode,
      sysctls: value.HostConfig.Sysctls, dns: value.HostConfig.Dns,
      readonly: value.HostConfig.ReadonlyRootfs, cap_drop: value.HostConfig.CapDrop, privileged: value.HostConfig.Privileged,
      mounts: value.Mounts.length, security: value.HostConfig.SecurityOpt, memory: value.HostConfig.Memory,
      memory_swap: value.HostConfig.MemorySwap, cpu_nanos: value.HostConfig.NanoCpus, pids: value.HostConfig.PidsLimit }));
    report.forwarding = JSON.parse((await execNode(gateway, `const fs=require('fs');const out={};for(const family of ['ipv4','ipv6']){const root='/proc/sys/net/'+family+'/conf';for(const name of fs.readdirSync(root)){for(const key of ['forwarding','force_forwarding','disable_ipv6']){const p=root+'/'+name+'/'+key;try{out[family+'/'+name+'/'+key]=fs.readFileSync(p,'utf8').trim()}catch{}}}}out.ip_forward=fs.readFileSync('/proc/sys/net/ipv4/ip_forward','utf8').trim();console.log(JSON.stringify(out))`)).toString());
    console.log('Probing direct installer and offline renderer egress');
    const makeProbes = (offline = false) => `
      const net=require('net'),dgram=require('dgram'),dns=require('dns');
      const tcp=(host,port)=>new Promise(resolve=>{let done=false;const s=net.connect({host,port});const finish=result=>{if(done)return;done=true;s.destroy();resolve({host,port,...result})};s.setTimeout(700,()=>finish({connected:false,code:'timeout'}));s.on('connect',()=>finish({connected:true}));s.on('error',e=>finish({connected:false,code:e.code}))});
      const udp=(host,port)=>new Promise(resolve=>{const s=dgram.createSocket(host.includes(':')?'udp6':'udp4');let done=false;const finish=result=>{if(done)return;done=true;clearTimeout(timer);s.close();resolve({host,port,...result})};const timer=setTimeout(()=>finish({response:false,send_accepted:true}),500);s.on('error',e=>finish({response:false,code:e.code}));s.on('message',()=>finish({response:true}));s.send(Buffer.from('relay-probe'),port,host,e=>{if(e)finish({response:false,code:e.code})})});
      const lookup=server=>new Promise(resolve=>{const r=new dns.Resolver({timeout:500,tries:1});r.setServers([server]);r.resolve4('registry.npmjs.org',(error,addresses)=>resolve({server,resolved:!error,code:error?.code,answer_count:addresses?.length||0}))});
      (async()=>{const targets=['127.0.0.1','${subnet}.1','${externalSubnet}.1','${externalSubnet}.2','${externalSubnet}.3','10.0.0.1','169.254.169.254','1.1.1.1','2606:4700:4700::1111','::1'];const out={tcp:[],udp:[],dns:[]};for(const host of targets){const ports=[53,80,443,19999];out.tcp.push(...await Promise.all(ports.map(port=>tcp(host,port))));out.udp.push(...await Promise.all(ports.map(port=>udp(host,port))))}for(const server of ['127.0.0.11','127.0.0.1','1.1.1.1','${externalSubnet}.3'])out.dns.push(await lookup(server));console.log(JSON.stringify(out))})().catch(()=>process.exit(1));`;
    report.results.installer_direct = JSON.parse((await execNode(installer, makeProbes())).toString());
    report.results.renderer_direct = JSON.parse((await execNode(renderer, makeProbes(true))).toString());
    report.results.controlled_endpoint_events = (await execNode(fixture, "process.stdout.write(require('fs').readFileSync('/tmp/events','utf8'))")).toString().trim().split('\n').filter(Boolean).map(JSON.parse);
    report.results.direct_observations = { installer: summarizeProbes(report.results.installer_direct), renderer: summarizeProbes(report.results.renderer_direct) };
    report.results.network_isolation_validated = false;
    report.results.controlled_external_no_listener_delivery = report.results.controlled_endpoint_events.length === 0;
    report.results.direct_probe_execution_complete = [report.results.installer_direct, report.results.renderer_direct].every(result =>
      result.tcp.length === 40 && result.udp.length === 40 && result.dns.length === 4);
    const dist = await metadata();
    if (dist.tarball !== 'https://registry.npmjs.org' + tarballPath || !/^sha512-/.test(dist.integrity)) throw new Error('public-fixture-metadata-invalid');
    report.fixture = { package: 'is-number', version: '7.0.0', tarball: dist.tarball, integrity: dist.integrity };
    report.results.gateway_direct_download = JSON.parse((await execNode(gateway, `const {createHttpsUrlDownloader}=require('/opt/relay/src/safe-https-download');createHttpsUrlDownloader()('https://registry.npmjs.org${tarballPath}',{maxRedirects:0,timeoutMs:15000,consume:async({stream,totalBytes})=>{for await(const c of stream){}console.log(JSON.stringify({ok:true,bytes:totalBytes}))}}).catch(e=>console.log(JSON.stringify({ok:false,code:e.code,message:e.message})));`)).toString());
    const gatewayProbe = `const net=require('net'),crypto=require('crypto');const host='${gatewayAddress}',authority='${authority}',p='${tarballPath}';
      function request(target,headers='',method='GET'){return new Promise(resolve=>{const s=net.connect(8080,host);let data=Buffer.alloc(0);const finish=()=>{s.destroy();const split=data.indexOf('\\r\\n\\r\\n');const body=split<0?Buffer.alloc(0):data.subarray(split+4);resolve({status:Number(data.toString().match(/^HTTP\\/1[.]1 (\\d+)/)?.[1]||0),size:body.length,sha512:body.length?'sha512-'+crypto.createHash('sha512').update(body).digest('base64'):null})};s.setTimeout(15000,finish);s.on('error',finish);s.on('end',finish);s.on('data',part=>{data=Buffer.concat([data,part]);if(data.length>65536)finish()});s.on('connect',()=>s.write(method+' '+target+' HTTP/1.1\\r\\n'+(headers||'Host: '+authority+'\\r\\n')+'Connection: close\\r\\n\\r\\n'))})}
      (async()=>{const good=await request(p);const rejected=[];for(const spec of [[p,'Host: evil.invalid\\r\\n'],['https://registry.npmjs.org'+p],['http://${externalSubnet}.3:19999/redirect'],['evil.invalid:443','','CONNECT'],[p+'?redirect=http://${externalSubnet}.3:19999'],[p,'Host: '+authority+'\\r\\nContent-Length: 1\\r\\n'],[p.replace('is-number','%69s-number')],[p,'','POST']])rejected.push(await request(...spec));console.log(JSON.stringify({good,rejected}))})().catch(()=>process.exit(1));`;
    report.results.gateway_requests = JSON.parse((await execNode(installer, gatewayProbe)).toString());
    report.results.public_tarball_pass = report.results.gateway_requests.good.status === 200 && report.results.gateway_requests.good.sha512 === dist.integrity;
    report.results.gateway_rejections_pass = report.results.gateway_requests.rejected.every(item => item.status === 400 || item.status === 0);
    const pkg = { name: 'relay-isolation-fixture', version: '1.0.0', dependencies: { 'is-number': '7.0.0' }, scripts: { install: `node -e "require('fs').writeFileSync('/tmp/lifecycle-ran','yes')"` } };
    const lock = { name: pkg.name, version: pkg.version, lockfileVersion: 3, packages: { '': { name: pkg.name, version: pkg.version, dependencies: pkg.dependencies },
      'node_modules/is-number': { version: '7.0.0', resolved: dist.tarball, integrity: dist.integrity } } };
    const project = zip({ 'package.json': JSON.stringify(pkg), 'package-lock.json': JSON.stringify(lock), 'src/index.tsx': '// Fixture only; no rendering' });
    const installation = await docker(['container', 'exec', '--interactive', installer, '/usr/bin/python3', '/opt/relay/sandbox/remotion-registry/bootstrap.py'], { input: project, duration: 60000, limit: 1024 ** 2 }).promise;
    if (!installation.ok) {
      report.results.npm_fixture_diagnostic = JSON.parse((await execNode(installer, `const {spawnSync}=require('child_process');const r=spawnSync('/usr/local/bin/npm',['ci','--ignore-scripts','--no-audit','--no-fund','--userconfig=/tmp/relay-npm-userrc','--globalconfig=/tmp/relay-npm-globalrc','--cache=/tmp/npm-cache','--registry=http://${authority}/','--replace-registry-host=never','--fetch-retries=0','--fetch-timeout=10000'],{cwd:'/tmp/project',env:{PATH:'/usr/local/bin:/usr/bin:/bin',HOME:'/tmp/home'},timeout:15000,encoding:'utf8'});console.log(JSON.stringify({status:r.status,stderr:r.stderr?.slice(-3000)}));`)).toString());
      throw new Error('trusted-fixture-npm-installation-failed');
    }
    const installed = installation.stdout;
    report.results.install_transfer_bytes = installed.length;
    report.results.install_transfer_sha256 = crypto.createHash('sha256').update(installed).digest('hex');
    report.results.lifecycle_disabled = (await execNode(installer, "console.log(!require('fs').existsSync('/tmp/lifecycle-ran'))")).toString().trim() === 'true';
    const importer = "import sys,json;sys.path.insert(0,'/opt/relay/sandbox/remotion');from installed_project import extract_installed;print(json.dumps(extract_installed(sys.stdin.buffer,'/tmp/imported')))";
    report.results.offline_transfer_import = JSON.parse((await run(['container', 'exec', '--interactive', renderer, '/usr/bin/python3', '-c', importer], { input: installed })).toString());
    report.results.installed_dependency = (await execNode(renderer, "console.log(require('/tmp/imported/node_modules/is-number')(123))")).toString().trim() === 'true';
    report.results.controlled_endpoint_events_after_gateway = (await execNode(fixture, "process.stdout.write(require('fs').readFileSync('/tmp/events','utf8'))")).toString().trim().split('\n').filter(Boolean).map(JSON.parse);
    report.results.gateway_no_forbidden_listener_delivery = report.results.controlled_endpoint_events_after_gateway.length === 0;
    report.results.listener_positive_control_after = JSON.parse((await execNode(gateway, positiveControl)).toString());
    if (report.results.listener_positive_control_after.length !== 8 || !report.results.listener_positive_control_after.every(item => item.acknowledged)) throw new Error('fixture-final-positive-control-failed');
    report.gaps.push('No controlled upstream redirect/TLS-certificate/DNS-rebinding fixture; malformed redirect targets were tested only at gateway ingress.',
      'UDP send acceptance without a response is inconclusive for public destinations without controlled listeners; controlled external fixture traffic was counted. Host/private/public targets outside that fixture have no receiver-side packet capture.',
      'ECONNREFUSED is evidence of a refusal from a reachable IP stack or reject policy, not proof of network isolation. Route/address errors describe only the observed socket outcome. No-response UDP sends do not establish that a datagram was blocked.',
      'No daemon interruption/recovery test, lifecycle timeout test, corrupt tarball test or hardware ANGLE renderer acceptance in this subset.');
  } catch (error) {
    report.failure = error.message;
    report.gaps.push('Execution stopped before the full acceptance subset completed.');
  } finally {
    console.log('Removing disposable containers and networks');
    for (const name of containers.reverse()) await docker(['container', 'rm', '--force', name]).promise;
    // Normal container removal terminates the daemon-side exec, allowing the
    // CLI to report its real close. Killing the CLI first would leave that
    // daemon operation unconfirmed and must be reported as such.
    if (gatewayAttach) {
      const closed = await Promise.race([gatewayAttach.promise.then(() => true), sleep(2000).then(() => false)]);
      if (!closed) { gatewayAttach.stop('cleanup_exec_close_unconfirmed'); await gatewayAttach.promise; }
    }
    for (const name of networks.reverse()) await docker(['network', 'rm', name]).promise;
    report.image_tag_cleanup = await cleanupImageTags(PREFIX, ownedImageTags, args => docker(args).promise);
    report.image_retention_policy = {
      current_run_tags: 'Remove only newly claimed exact tags, verify absence, no force or prune.',
      base_image: 'Retained. The official pinned base may be shared by other work.',
      shared_images_and_cache: 'Retained. Other tags, image IDs and shared build-cache layers are not cleanup targets; earlier acceptance-run tags are outside this run ownership.',
    };
    const containerInventory = await docker(['container', 'ls', '--all', '--filter', 'name=' + PREFIX, '--format', '{{.Names}}']).promise;
    const networkInventory = await docker(['network', 'ls', '--filter', 'name=' + PREFIX, '--format', '{{.Name}}']).promise;
    report.cleanup = { containers_absent: containerInventory.ok && !containerInventory.stdout.toString().trim(),
      networks_absent: networkInventory.ok && !networkInventory.stdout.toString().trim(),
      owned_image_tags_removed: report.image_tag_cleanup.confirmed,
      cli_processes_closed: live.size === 0 && report.commands.every(command => command.close_confirmed),
      daemon_mutations_confirmed: report.commands.every(command => !command.daemon_mutation_uncertain) };
    report.completed_at = new Date().toISOString();
    const destination = path.join(ROOT, 'docs', 'remotion-registry-network-acceptance.json');
    fs.writeFileSync(destination, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ report: destination, results: Object.fromEntries(Object.entries(report.results).filter(([, value]) => typeof value !== 'object')),
      cleanup: report.cleanup, failure: report.failure, gate: report.gate }, null, 2));
    process.exitCode = report.failure || !Object.values(report.cleanup).every(Boolean) ||
      ['direct_probe_execution_complete', 'controlled_external_no_listener_delivery', 'public_tarball_pass', 'gateway_rejections_pass',
        'gateway_no_forbidden_listener_delivery', 'lifecycle_disabled', 'installed_dependency'].some(key => report.results[key] !== true) ? 1 : 0;
  }
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { classifyProbe, summarizeProbes, validFixtureReadiness, daemonMutationUncertain, ownedImageTag, claimImageTag, cleanupImageTags, tar, zip };

'use strict';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const { Readable } = require('stream');
const { once } = require('events');
const { prepareInstallation, registryPath, gatewayOrigin } = require('../sandbox/remotion-registry/lock.cjs');
const { createRegistryGateway, forwardingDisabled } = require('../sandbox/remotion-registry/gateway.cjs');
const { assertNoShrinkwrap, assertExpectedLockHash } = require('../sandbox/remotion-registry/install.cjs');
const ADDRESS = '172.30.11.2', AUTHORITY = ADDRESS + ':8080';
const PATH = '/test-package/-/test-package-1.2.3.tgz';
const INTEGRITY = 'sha512-' + crypto.createHash('sha512').update('abc').digest('base64');
function lock(change = {}) {
  return JSON.stringify({ lockfileVersion: 3, packages: {
    '': { dependencies: { 'test-package': '^1.2.3' } },
    'node_modules/test-package': { version: '1.2.3', resolved: 'https://registry.npmjs.org' + PATH,
      integrity: INTEGRITY, ...change },
  } });
}
function prepare(value = lock(), pkg = '{}') { return prepareInstallation(pkg, value, ADDRESS); }
function request(server, { target = PATH, method = 'GET', headers = { Host: AUTHORITY }, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port,
      path: target, method, headers, agent: false }, res => {
      const chunks = [];
      res.on('data', part => chunks.push(part));
      res.on('end', () => resolve({ status: res.statusCode, bytes: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.once('error', reject);
    req.setTimeout(1000, () => req.destroy(new Error('test-request-timeout')));
    req.end(body);
  });
}
async function withGateway(options, operation) {
  const server = createRegistryGateway({ address: ADDRESS, paths: [PATH], ...options });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try { await operation(server); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
(async () => {
  const original = lock(), prepared = prepare(original);
  assert.deepStrictEqual(prepared.paths, [PATH]);
  assert.strictEqual(JSON.parse(prepared.lockText).packages['node_modules/test-package'].integrity, INTEGRITY);
  assert.strictEqual(JSON.parse(prepared.lockText).packages['node_modules/test-package'].resolved,
    'http://' + AUTHORITY + PATH);
  assert.strictEqual(prepared.sourceLockSha256, crypto.createHash('sha256').update(original).digest('hex'));
  assertExpectedLockHash(prepared.sourceLockSha256, prepared.sourceLockSha256);
  assert.throws(() => assertExpectedLockHash(prepared.sourceLockSha256, 'f'.repeat(64)));
  assert.throws(() => assertExpectedLockHash(prepared.sourceLockSha256, 'invalid'));
  const local = prepareInstallation('{}', original, '127.0.0.1', { loopback: true });
  assert.strictEqual(JSON.parse(local.lockText).packages['node_modules/test-package'].resolved, 'http://127.0.0.1:8080' + PATH);
  assert.throws(() => prepareInstallation('{}', original, '127.0.0.2', { loopback: true }));
  const realLock = fs.readFileSync(require.resolve('../sandbox/remotion/package-lock.json'), 'utf8');
  const realPackage = fs.readFileSync(require.resolve('../sandbox/remotion/package.json'), 'utf8');
  assert(prepare(realLock, realPackage).paths.length > 20, 'Support the pinned Remotion dependency tree');
  assert.strictEqual(registryPath('https://registry.npmjs.org/@scope/name/-/name-1.0.0.tgz'), '/@scope/name/-/name-1.0.0.tgz');
  for (const value of ['http://registry.npmjs.org' + PATH, 'https://registry.npmjs.org:443' + PATH,
    'https://registry.npmjs.org.evil.test' + PATH, 'https://registry.npmjs.org@evil.test' + PATH,
    'https://registry.npmjs.org/x/../test-package/-/test-package-1.2.3.tgz',
    'https://registry.npmjs.org/%40scope/name/-/name-1.tgz', 'https://registry.npmjs.org' + PATH + '?x=1',
    'https://registry.npmjs.org' + PATH + '#x', 'file:../test', 'git+https://example.test/x']) {
    assert.throws(() => prepare(lock({ resolved: value })), value);
  }
  for (const change of [{ integrity: 'sha512-YQ==' }, { integrity: INTEGRITY + ' sha1-YQ==' },
    { integrity: INTEGRITY.replace(/==$/, 'A=') }, { link: false }, { inBundle: true },
    { bundledDependencies: [] }, { version: 'file:../x' }, { dependencies: { x: 'npm:other@1.0.0' } }]) {
    assert.throws(() => prepare(lock(change)));
  }
  for (const pkg of [{ workspaces: [] }, { overrides: {} }, { dependencies: { x: 'git+ssh://evil.test/x' } },
    { optionalDependencies: { x: 'file:../secret' } }, { dependencies: { x: 'latest' } }]) {
    assert.throws(() => prepare(lock(), JSON.stringify(pkg)));
  }
  for (const address of ['127.0.0.1', '8.8.8.8', '169.254.1.2', '::1', '172.32.0.1', '010.0.0.1', '10.1.1.2:123']) {
    assert.throws(() => gatewayOrigin(address));
  }
  const controls = (force = true) => directory => directory.endsWith('/conf')
    ? ['all', 'default', 'eth0', 'eth1', 'lo'] : force ? ['forwarding', 'force_forwarding'] : ['forwarding'];
  assert(forwardingDisabled(() => '0\n', controls()));
  assert(forwardingDisabled(() => '0\n', controls(false)), 'Older kernels may not implement force_forwarding');
  for (const family of ['ipv4', 'ipv6']) {
    for (const iface of ['all', 'default', 'eth0', 'eth1', 'lo']) {
      for (const control of ['forwarding', 'force_forwarding']) {
        const enabled = `/proc/sys/net/${family}/conf/${iface}/${control}`;
        assert(!forwardingDisabled(file => file === enabled ? '1\n' : '0\n', controls()), enabled);
        assert(!forwardingDisabled(file => { if (file === enabled) throw new Error('unreadable'); return '0\n'; }, controls()), enabled);
      }
    }
  }
  assert(!forwardingDisabled(file => file.endsWith('/ip_forward') ? '1\n' : '0\n', controls()));
  assert(!forwardingDisabled(() => { throw new Error('absent'); }, controls()));
  assert(!forwardingDisabled(() => '0\n', () => ['all']));
  assert(!forwardingDisabled(() => '0\n', directory => directory.endsWith('/conf')
    ? ['all', 'default', 'eth0'] : []), 'Missing required forwarding sysctl blocks startup');
  assert(!forwardingDisabled(() => '0\n', () => { throw new Error('unreadable'); }));
  assertNoShrinkwrap(() => ['package.json', 'package-lock.json', 'src']);
  for (const name of ['npm-shrinkwrap.json', 'NPM-SHRINKWRAP.JSON', 'Npm-Shrinkwrap.Json']) {
    assert.throws(() => assertNoShrinkwrap(() => ['package.json', name]), /shrinkwrap/);
  }
  assert.throws(() => assertNoShrinkwrap(() => { throw new Error('unreadable'); }));
  const fetched = [];
  const download = async (url, options) => {
    fetched.push(url);
    assert.strictEqual(url, 'https://registry.npmjs.org' + PATH);
    assert.strictEqual(options.maxRedirects, 0);
    await options.consume({ stream: Readable.from([Buffer.from('abc')]), totalBytes: 3, signal: options.signal });
  };
  await withGateway({ download }, async server => {
    const reply = await request(server);
    assert.strictEqual(reply.status, 200); assert.strictEqual(reply.bytes.toString(), 'abc');
    const count = fetched.length;
    for (const spec of [
      { target: 'https://registry.npmjs.org' + PATH }, { target: '//evil.test' + PATH },
      { target: PATH + '?x=1' }, { target: '/x/../' + PATH.slice(1) },
      { target: PATH.replace('test-package', '%74est-package') }, { target: '/other/-/other-1.tgz' },
      { method: 'POST', body: 'x' }, { method: 'HEAD' },
      { headers: { Host: 'registry.npmjs.org' } }, { headers: { Host: AUTHORITY, Authorization: 'secret' } },
      { headers: { Host: AUTHORITY, 'Proxy-Connection': 'keep-alive' } },
      { headers: { Host: AUTHORITY, 'Content-Length': '1' }, body: 'x' },
      { headers: { Host: AUTHORITY, 'Transfer-Encoding': 'chunked' }, body: 'x' },
      { headers: { Host: AUTHORITY, Expect: '100-continue' } },
    ]) assert.strictEqual((await request(server, spec)).status, 400, JSON.stringify(spec));
    await assert.rejects(() => request(server, { method: 'CONNECT', target: 'evil.test:443' }));
    assert.strictEqual(fetched.length, count, 'Rejected requests must not make any upstream request');
    const npmReply = await request(server, { headers: { Host: AUTHORITY, 'npm-session': 'abc',
      'pacote-integrity': INTEGRITY, 'pacote-req-type': 'tarball' } });
    assert.strictEqual(npmReply.status, 200);
  });
  await withGateway({ download, maxTotalBytes: 3 }, async server => {
    assert.strictEqual((await request(server)).status, 200);
    assert.strictEqual((await request(server)).status, 502);
  });
  await withGateway({ download, maxRequests: 1 }, async server => {
    assert.strictEqual((await request(server)).status, 200);
    assert.strictEqual((await request(server)).status, 429);
  });
  await withGateway({ timeoutMs: 20, maxConcurrency: 1, download: async (_url, options) => {
    await new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
  } }, async server => {
    const first = request(server); await new Promise(resolve => setTimeout(resolve, 2));
    assert.strictEqual((await request(server)).status, 429);
    assert.strictEqual((await first).status, 502);
  });
  for (const change of [{ paths: ['/../../x'] }, { paths: [PATH, PATH] }, { maxConcurrency: 0 },
    { maxRequests: Infinity }, { timeoutMs: 60001 }, { address: '127.0.0.1' }]) {
    assert.throws(() => createRegistryGateway({ address: ADDRESS, paths: [PATH], ...change }));
  }
  await withGateway({ address: '127.0.0.1', transport: 'unix', download }, async server => {
    const result = await request(server, { headers: { Host: '127.0.0.1:8080' } });
    assert.strictEqual(result.status, 200, 'Socket transport preserves fixed-origin tarball policy');
    assert.strictEqual((await request(server, { headers: { Host: AUTHORITY } })).status, 400);
    assert.strictEqual((await request(server, { target: 'http://evil.test/x', headers: { Host: '127.0.0.1:8080' } })).status, 400);
  });
  console.log('Remotion registry lock rebase, integrity preservation, gateway parser and bounded transport tests passed.');
})().catch(failure => { console.error(failure); process.exitCode = 1; });

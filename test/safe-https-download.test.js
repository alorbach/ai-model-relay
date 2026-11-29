'use strict';
const assert = require('assert');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { createHttpsUrlDownloader, isPublicAddress, parsePublicHttpsUrl } = require('../src/safe-https-download');

function fixture(replies, answers = [{ address: '93.184.215.14', family: 4 }], socketOverride = {}) {
  const requests = [];
  const names = [];
  const downloader = createHttpsUrlDownloader({
    lookup: async (name, options) => { names.push(name); assert.deepEqual(options, { all: true, verbatim: true }); return typeof answers === 'function' ? answers(name) : answers; },
    request(options, callback) {
      const req = new EventEmitter();
      req.setTimeout = (ms, handler) => { req.timeout = handler; assert(ms > 0); };
      req.destroy = failure => { req.destroyed = true; if (failure) req.emit('error', failure); };
      req.end = () => queueMicrotask(() => {
        const socket = new EventEmitter();
        socket.authorized = true;
        socket.remoteAddress = options.family === 6 ? '2606:4700:4700::1111' : '93.184.215.14';
        Object.assign(socket, socketOverride);
        req.emit('socket', socket);
        socket.emit('secureConnect');
        if (req.destroyed) return;
        const reply = replies.shift();
        assert(reply, 'Unexpected request');
        if (reply.hang) return;
        const incoming = reply.stream || Readable.from(reply.bytes === undefined ? [Buffer.from('abc')] : reply.bytes, { objectMode: false });
        incoming.statusCode = reply.status ?? 200;
        incoming.headers = reply.headers ?? { 'content-length': '3' };
        incoming.complete = reply.complete ?? true;
        callback(incoming);
      });
      requests.push({ options, req });
      return req;
    },
  });
  return { downloader, requests, names };
}
async function collect({ stream, totalBytes }) {
  const chunks = [];
  for await (const bytes of stream) chunks.push(bytes);
  return { bytes: Buffer.concat(chunks), totalBytes };
}
async function rejects(operation, code) { await assert.rejects(operation, failure => failure.code === code, code); }

(async () => {
  for (const address of [
    '0.0.0.0', '0.2.3.4', '10.255.0.1', '100.64.0.1', '100.127.255.255', '127.0.0.1', '169.254.169.254',
    '172.16.0.1', '172.31.255.255', '192.0.0.9', '192.0.2.1', '192.31.196.1', '192.52.193.1',
    '192.88.99.1', '192.168.1.1', '192.175.48.1', '198.18.0.1', '198.19.255.255', '198.51.100.1',
    '203.0.113.1', '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
    '::', '::1', '::127.0.0.1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '64:ff9b::a00:1', '64:ff9b:1::1',
    '100::1', '2001::1', '2001:2::1', '2001:20::1', '2001:1ff:ffff::1', '2001:db8::1', '2002:7f00:1::1',
    '2620:4f:8000::1', '3fff::1', '3fff:fff:ffff::1', '4000::1', '5f00::1', 'fc00::1', 'fdff::1', 'fe80::1',
    'fec0::1', 'ff02::1', 'fe80::1%eth0', 'invalid', '',
  ]) assert.equal(isPublicAddress(address), false, address);
  for (const address of ['8.8.8.8', '93.184.215.14', '100.63.255.255', '100.128.0.1', '172.15.0.1', '172.32.0.1', '192.169.1.1', '2001:4860:4860::8888', '2606:4700:4700::1111', '2a00:1450::1']) assert.equal(isPublicAddress(address), true, address);
  for (const url of ['http://example.com/a', 'https://user:pass@example.com/', 'https://example.com:444/', 'https://example.com/#a', 'https://127.1/', 'https://0x7f000001/', 'https://2130706433/', 'https://[::ffff:127.0.0.1]/', 'https://[::1]/', 'https://localhost/', 'https://a.local/', 'https://example.com\\@127.0.0.1/', ' https://example.com/', 'file:///etc/passwd']) assert.throws(() => parsePublicHttpsUrl(url), url);

  const good = fixture([{}]);
  const result = await good.downloader('https://example.com/path?secret=value', { consume: collect });
  assert.equal(result.bytes.toString(), 'abc');
  assert.equal(result.totalBytes, 3);
  const options = good.requests[0].options;
  assert.equal(options.hostname, 'example.com');
  assert.equal(options.servername, 'example.com');
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.agent, false);
  assert.equal(options.autoSelectFamily, false);
  assert.equal(options.port, 443);
  assert.equal(options.path, '/path?secret=value');
  assert.equal(options.headers['Accept-Encoding'], 'identity');
  assert(!Object.keys(options.headers).some(name => /token|authorization|cookie|origin/i.test(name)));
  assert.equal(options.checkServerIdentity('attacker.example', { subject: { CN: 'attacker.example' } }).code, 'ERR_TLS_CERT_ALTNAME_INVALID');
  await new Promise((resolve, reject) => options.lookup('rebound.example', {}, (failure, address, family) => { if (failure) return reject(failure); assert.equal(address, '93.184.215.14'); assert.equal(family, 4); resolve(); }));
  await new Promise(resolve => options.lookup('rebound.example', { all: true }, (failure, addresses) => { assert.ifError(failure); assert.deepEqual(addresses, [{ address: '93.184.215.14', family: 4 }]); resolve(); }));
  assert.deepEqual(good.names, ['example.com']);

  const mixed = fixture([], [{ address: '93.184.215.14', family: 4 }, { address: '127.0.0.1', family: 4 }]);
  await rejects(() => mixed.downloader('https://example.com/', { consume: collect }), 'URL_BLOCKED');
  assert.equal(mixed.requests.length, 0);
  for (const destination of ['http://example.com/', 'https://169.254.169.254/latest/meta-data/', 'https://[fc00::1]/', 'https://user:pass@example.com/']) {
    const redirected = fixture([{ status: 302, headers: { location: destination } }]);
    await assert.rejects(() => redirected.downloader('https://example.com/', { consume: collect }));
    assert.equal(redirected.requests.length, 1);
  }
  const rebinding = fixture([{ status: 302, headers: { location: '/next' } }], () => rebinding.names.length === 1 ? [{ address: '93.184.215.14', family: 4 }] : [{ address: '10.0.0.1', family: 4 }]);
  await rejects(() => rebinding.downloader('https://example.com/', { consume: collect }), 'URL_BLOCKED');
  assert.equal(rebinding.requests.length, 1);
  const loop = fixture(Array(4).fill({ status: 302, headers: { location: '/' } }));
  await rejects(() => loop.downloader('https://example.com/', { consume: collect }), 'URL_REDIRECT_LIMIT');
  assert.equal(loop.requests.length, 4);
  const relative = fixture([{ status: 302, headers: { location: '/download' } }, {}]);
  await relative.downloader('https://example.com/', { consume: collect });
  assert.equal(relative.requests[1].options.path, '/download');
  assert.deepEqual(relative.names, ['example.com', 'example.com']);
  for (const override of [{ authorized: false }, { remoteAddress: '127.0.0.1' }, { remoteAddress: '8.8.8.8' }]) {
    await rejects(() => fixture([{}], undefined, override).downloader('https://example.com/', { consume: collect }), 'URL_BLOCKED');
  }
  await fixture([{}], undefined, { remoteAddress: '::ffff:93.184.215.14' }).downloader('https://example.com/', { consume: collect });
  const v6 = fixture([{}], [{ address: '2606:4700:4700::1111', family: 6 }]);
  await v6.downloader('https://example.com/', { consume: collect });
  assert.equal(v6.requests[0].options.family, 6);
  for (const reply of [{ status: 404 }, { headers: {} }, { headers: { 'content-length': '3', 'transfer-encoding': 'chunked' } }, { headers: { 'content-length': '3', 'content-encoding': 'gzip' } }, { headers: { 'content-length': '0' } }, { headers: { 'content-length': '03' } }]) {
    await rejects(() => fixture([reply]).downloader('https://example.com/', { consume: collect }), 'URL_RESPONSE');
  }
  await rejects(() => fixture([{}]).downloader('https://example.com/', { maxBytes: 2, consume: collect }), 'URL_SIZE');
  await rejects(() => fixture([{ bytes: [Buffer.from('abcd')] }]).downloader('https://example.com/', { consume: collect }), 'URL_SIZE');
  await rejects(() => fixture([{ bytes: [Buffer.from('ab')] }]).downloader('https://example.com/', { consume: collect }), 'URL_SIZE');
  await rejects(() => fixture([{ complete: false }]).downloader('https://example.com/', { consume: collect }), 'URL_SIZE');
  await rejects(() => fixture([{}]).downloader('https://example.com/', { consume: async () => ({}) }), 'URL_SIZE');
  const slowDns = createHttpsUrlDownloader({ lookup: () => new Promise(() => {}), request: () => assert.fail('No request before DNS') });
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await rejects(() => slowDns('https://example.com/', { consume: collect, timeoutMs: 20 }), 'URL_TIMEOUT');
    await rejects(() => fixture([{ hang: true }]).downloader('https://example.com/', { consume: collect, timeoutMs: 20 }), 'URL_TIMEOUT');
    const controller = new AbortController();
    controller.abort();
    await rejects(() => fixture([]).downloader('https://example.com/', { consume: collect, signal: controller.signal }), 'URL_CANCELLED');
  } finally { clearInterval(keepAlive); }
  console.log('Safe HTTPS download tests passed');
})().catch(failure => { console.error(failure); process.exitCode = 1; });

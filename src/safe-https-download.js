'use strict';

// Direct HTTPS only: never use ambient proxy settings, connection pools, a second
// DNS lookup, or redirects performed by an HTTP library. Special-purpose ranges
// are deliberately rejected even where IANA permits a more-specific exception.
// Registry references: https://www.iana.org/assignments/iana-ipv4-special-registry
// https://www.iana.org/assignments/iana-ipv6-special-registry
const dns = require('dns').promises;
const https = require('https');
const net = require('net');
const tls = require('tls');
const { Readable } = require('stream');

function error(code) { return Object.assign(new Error('HTTPS file import could not be completed.'), { code }); }
function ipv4Number(address) { return address.split('.').reduce((value, part) => value * 256 + Number(part), 0); }
function ipv6Number(address) {
  if (address.includes('.')) {
    const at = address.lastIndexOf(':');
    const value = ipv4Number(address.slice(at + 1));
    address = `${address.slice(0, at)}:${Math.floor(value / 65536).toString(16)}:${(value % 65536).toString(16)}`;
  }
  const parts = address.split('::');
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts[1] ? parts[1].split(':') : [];
  const words = parts.length === 1 ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return words.reduce((value, word) => (value << 16n) + BigInt(`0x${word}`), 0n);
}
function inV4(value, base, bits) { const divisor = 2 ** (32 - bits); return Math.floor(value / divisor) === Math.floor(ipv4Number(base) / divisor); }
function inV6(value, base, bits) { return value >> BigInt(128 - bits) === ipv6Number(base) >> BigInt(128 - bits); }
const V4_DENIED = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.31.196.0', 24], ['192.52.193.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['192.175.48.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
];
function isPublicAddress(address) {
  if (typeof address !== 'string' || address.includes('%')) return false;
  const family = net.isIP(address);
  if (family === 4) return !V4_DENIED.some(([base, bits]) => inV4(ipv4Number(address), base, bits));
  if (family !== 6) return false;
  const value = ipv6Number(address);
  return inV6(value, '2000::', 3) && ![
    ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['2620:4f:8000::', 48], ['3fff::', 20],
  ].some(([base, bits]) => inV6(value, base, bits));
}
function sameAddress(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  // A socket may report the IPv4 peer in IPv4-mapped IPv6 notation.
  if (net.isIP(left) === 6 && left.toLowerCase().startsWith('::ffff:') && net.isIP(right) === 4) return ipv6Number(left) === 0xffff00000000n + BigInt(ipv4Number(right));
  if (net.isIP(left) !== net.isIP(right)) return false;
  return net.isIP(left) === 6 ? ipv6Number(left) === ipv6Number(right) : left === right;
}
function parsePublicHttpsUrl(value, base) {
  if (typeof value !== 'string' || !value || value.length > 8192 || /[\x00-\x20\x7f\\]/.test(value)) throw error('URL_INVALID');
  let url;
  try { url = base ? new URL(value, base) : new URL(value); } catch { throw error('URL_INVALID'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || (url.port && url.port !== '443')) throw error('URL_INVALID');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host || host.includes('%') || (!net.isIP(host) && (!host.includes('.') || host.endsWith('.localhost') || host.endsWith('.local') || host === 'localhost'))) throw error('URL_BLOCKED');
  if (net.isIP(host) && !isPublicAddress(host)) throw error('URL_BLOCKED');
  return url;
}
function boundedInteger(value, fallback, maximum) {
  value = value ?? fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error('Invalid HTTPS download limit');
  return value;
}

function createHttpsUrlDownloader({ lookup = dns.lookup.bind(dns), request = https.request } = {}) {
  return async function download(input, { consume, maxBytes = 1024 ** 3, timeoutMs = 120000, idleTimeoutMs = 15000, maxRedirects = 3, signal } = {}) {
    maxBytes = boundedInteger(maxBytes, 1024 ** 3, 1024 ** 4);
    timeoutMs = boundedInteger(timeoutMs, 120000, 600000);
    idleTimeoutMs = boundedInteger(idleTimeoutMs, 15000, 60000);
    if (typeof consume !== 'function' || !Number.isInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 5) throw new Error('Invalid HTTPS download options');
    const controller = new AbortController();
    let currentRequest;
    let response;
    let limitedStream;
    let rejectAbort;
    const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
    // Each raced operation handles this rejection; it is also observed while a
    // consumer is doing asynchronous disk work rather than reading the socket.
    abortPromise.catch(() => {});
    const cancel = reason => {
      if (controller.signal.aborted) return;
      controller.abort(reason);
      rejectAbort(reason);
      currentRequest?.destroy(reason);
      response?.destroy(reason);
      limitedStream?.destroy(reason);
    };
    const onAbort = () => cancel(error('URL_CANCELLED'));
    const timer = setTimeout(() => cancel(error('URL_TIMEOUT')), timeoutMs);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const race = operation => Promise.race([operation, abortPromise]);
    try {
      let url = parsePublicHttpsUrl(input);
      for (let redirects = 0; ; redirects++) {
        if (controller.signal.aborted) throw controller.signal.reason;
        const host = url.hostname.replace(/^\[|\]$/g, '');
        let addresses = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await race(lookup(host, { all: true, verbatim: true }));
        // Reject mixed public/private answers too. Never fall back to a new DNS
        // answer on connect failure. The next user request must validate afresh.
        if (!Array.isArray(addresses) || !addresses.length || addresses.length > 32 || addresses.some(item => !item || !isPublicAddress(item.address) || net.isIP(item.address) !== item.family)) throw error('URL_BLOCKED');
        const pinned = addresses[0];
        response = await race(new Promise((resolve, reject) => {
          currentRequest = request({
            protocol: 'https:', hostname: host, port: 443, path: url.pathname + url.search,
            method: 'GET', agent: false, family: pinned.family, autoSelectFamily: false,
            servername: net.isIP(host) ? '' : host, rejectUnauthorized: true,
            checkServerIdentity: (_servername, certificate) => tls.checkServerIdentity(host, certificate),
            lookup: (_name, options, callback) => {
              if (typeof options === 'function') { callback = options; options = {}; }
              if (options?.all) callback(null, [{ ...pinned }]);
              else callback(null, pinned.address, pinned.family);
            },
            headers: { Accept: 'application/octet-stream, */*;q=0.8', 'Accept-Encoding': 'identity', 'User-Agent': 'AI-Model-Relay-File-Import' },
            maxHeaderSize: 16384,
          }, incoming => {
            // Keep errors observed even between receipt of headers and opening
            // the async iterator. No data is read until the consumer is ready.
            incoming.on('error', () => {});
            resolve(incoming);
          });
          currentRequest.once('error', reject);
          currentRequest.once('socket', socket => {
            socket.once('secureConnect', () => {
              if (!socket.authorized || !sameAddress(socket.remoteAddress, pinned.address)) currentRequest.destroy(error('URL_BLOCKED'));
            });
          });
          currentRequest.setTimeout(idleTimeoutMs, () => cancel(error('URL_TIMEOUT')));
          currentRequest.end();
        }));
        if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
          const location = response.headers.location;
          response.destroy();
          if (redirects >= maxRedirects) throw error('URL_REDIRECT_LIMIT');
          url = parsePublicHttpsUrl(location, url);
          continue;
        }
        if (response.statusCode !== 200) throw error('URL_RESPONSE');
        const encoding = response.headers['content-encoding'];
        const length = response.headers['content-length'];
        // Unknown lengths are rejected: reserve the exact byte budget before
        // accepting the first response byte, including all concurrent imports.
        if ((encoding && encoding !== 'identity') || response.headers['transfer-encoding'] || typeof length !== 'string' || !/^[1-9][0-9]*$/.test(length)) throw error('URL_RESPONSE');
        const totalBytes = Number(length);
        if (!Number.isSafeInteger(totalBytes) || totalBytes > maxBytes) throw error('URL_SIZE');
        const incoming = response;
        let received = 0;
        limitedStream = Readable.from((async function* () {
          for await (const bytes of incoming) {
            received += bytes.length;
            if (received > totalBytes || received > maxBytes) throw error('URL_SIZE');
            yield bytes;
          }
          if (!incoming.complete || received !== totalBytes) throw error('URL_SIZE');
        })(), { objectMode: false, highWaterMark: 64 * 1024 });
        limitedStream.on('error', () => {});
        // Await the import transaction itself after cancellation so its rollback
        // finishes before a route can release its admission slot or close.
        const result = await consume({ stream: limitedStream, totalBytes, signal: controller.signal });
        if (controller.signal.aborted) throw controller.signal.reason;
        if (received !== totalBytes || !limitedStream.readableEnded) throw error('URL_SIZE');
        return result;
      }
    } catch (failure) {
      // Network and DNS failures may contain source URLs or resolved addresses.
      // Only bounded stable error codes cross this module's public boundary.
      if (failure && (/^URL_/.test(failure.code || '') || ['LIMIT_EXCEEDED', 'STORE_BUSY', 'UPLOAD_HASH', 'INVALID_ARGUMENT'].includes(failure.code))) throw failure;
      throw error('URL_UNAVAILABLE');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      currentRequest?.destroy();
      response?.destroy();
      limitedStream?.destroy();
    }
  };
}

const downloadHttpsUrl = createHttpsUrlDownloader();
module.exports = { downloadHttpsUrl, createHttpsUrlDownloader, isPublicAddress, parsePublicHttpsUrl };

'use strict';

const http = require('http');
const fs = require('fs');
const { pipeline } = require('stream/promises');
const { ORIGIN, registryPath, gatewayOrigin } = require('./lock.cjs');
const { createHttpsUrlDownloader } = require('../../src/safe-https-download');

function forwardingDisabled(readFile = fs.readFileSync, readNames = fs.readdirSync) {
  try {
    if (readFile('/proc/sys/net/ipv4/ip_forward', 'utf8').trim() !== '0') return false;
    for (const family of ['ipv4', 'ipv6']) {
      const base = `/proc/sys/net/${family}/conf`;
      const interfaces = readNames(base);
      if (!interfaces.includes('all') || !interfaces.includes('default') ||
          interfaces.some(name => !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(name))) return false;
      for (const name of interfaces) {
        const directory = `${base}/${name}`;
        const controls = readNames(directory);
        if (!controls.includes('forwarding') || readFile(`${directory}/forwarding`, 'utf8').trim() !== '0') return false;
        // force_forwarding is absent on older kernels. Where the kernel
        // exposes it, zero forwarding alone does not establish isolation.
        // Inventory/read failures fail closed; absence is allowed only after
        // successfully enumerating the actual interface's proc directory.
        if (controls.includes('force_forwarding') &&
            readFile(`${directory}/force_forwarding`, 'utf8').trim() !== '0') return false;
      }
    }
    return true;
  } catch { return false; }
}
function validRequest(request, authority, allowed) {
  if (request.httpVersion !== '1.1' || request.method !== 'GET' ||
      !allowed.has(request.url) || request.headers.host !== authority) return false;
  const seen = new Set();
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const key = request.rawHeaders[i].toLowerCase(), value = request.rawHeaders[i + 1];
    if (seen.has(key) || !['host', 'accept', 'accept-encoding', 'connection', 'user-agent',
      'npm-command', 'npm-auth-type', 'npm-scope', 'npm-session', 'npm-in-ci', 'pacote-version', 'pacote-req-type', 'pacote-pkg-id', 'pacote-integrity'].includes(key)) return false;
    if (typeof value !== 'string' || value.length > 2048) return false;
    seen.add(key);
  }
  return seen.has('host');
}
function createRegistryGateway({ address, paths, transport = 'tcp', download = createHttpsUrlDownloader(),
  timeoutMs = 30000, maxResponseBytes = 64 * 1024 ** 2,
  maxTotalBytes = 512 * 1024 ** 2, maxRequests = 4096, maxConcurrency = 4 } = {}) {
  if (!['tcp', 'unix'].includes(transport) || (transport === 'unix' && address !== '127.0.0.1')) throw new Error('registry-gateway-config-invalid');
  const origin = gatewayOrigin(address, transport === 'unix'), authority = origin.slice(7);
  if (!Array.isArray(paths) || paths.length > 2048 || new Set(paths).size !== paths.length) throw new Error('registry-gateway-config-invalid');
  const allowed = new Set(paths);
  for (const path of paths) registryPath(ORIGIN + path);
  for (const [value, ceiling] of [[timeoutMs, 60000], [maxResponseBytes, 64 * 1024 ** 2],
    [maxTotalBytes, 1024 ** 3], [maxRequests, 4096], [maxConcurrency, 8]]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) throw new Error('registry-gateway-config-invalid');
  }
  let active = 0, requests = 0, reservedBytes = 0;
  const reject = (response, code) => {
    response.writeHead(code, { Connection: 'close', 'Content-Length': '0' }); response.end();
  };
  const server = http.createServer({ maxHeaderSize: 8192, insecureHTTPParser: false }, async (request, response) => {
    // Consume no request body and forward no incoming header. The upstream
    // downloader creates a new direct TLS connection to the fixed npm origin.
    if (!validRequest(request, authority, allowed)) return reject(response, 400);
    if (++requests > maxRequests || active >= maxConcurrency) return reject(response, 429);
    active++;
    const controller = new AbortController();
    const cancel = () => { if (!response.writableFinished) controller.abort(); };
    response.once('close', cancel);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      await download(ORIGIN + request.url, {
        signal: controller.signal, maxBytes: maxResponseBytes,
        timeoutMs, idleTimeoutMs: Math.min(timeoutMs, 10000), maxRedirects: 0,
        consume: async ({ stream, totalBytes, signal }) => {
          if (reservedBytes + totalBytes > maxTotalBytes) throw new Error('registry-byte-limit');
          // Reservations never return to the job budget, including failed
          // transfers; retries cannot evade the aggregate download bound.
          reservedBytes += totalBytes;
          response.writeHead(200, { 'Content-Type': 'application/octet-stream',
            'Content-Length': String(totalBytes), Connection: 'close' });
          await pipeline(stream, response, { signal });
        },
      });
    } catch {
      if (response.headersSent) response.destroy();
      else reject(response, 502);
    } finally {
      clearTimeout(timer); response.removeListener('close', cancel); active--;
    }
  });
  server.headersTimeout = 5000;
  server.requestTimeout = 5000;
  server.timeout = Math.min(timeoutMs, 10000);
  server.keepAliveTimeout = 1;
  server.maxRequestsPerSocket = 1;
  server.maxConnections = 16;
  // Node handles CONNECT and upgrade outside the request event.
  server.on('connect', (_request, socket) => socket.destroy());
  server.on('upgrade', (_request, socket) => socket.destroy());
  server.on('checkContinue', (_request, response) => reject(response, 400));
  server.on('checkExpectation', (_request, response) => reject(response, 400));
  server.on('clientError', (_failure, socket) => socket.destroy());
  return server;
}
async function main() {
  // This is an experimental container entrypoint, never a host service.
  if (process.platform !== 'linux') throw new Error('registry-container-required');
  const chunks = []; let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 1024 ** 2) throw new Error('registry-gateway-config-invalid');
    chunks.push(chunk);
  }
  const config = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!config || !['address,paths', 'address,paths,transport'].includes(Object.keys(config).sort().join(','))) throw new Error('registry-gateway-config-invalid');
  if (config.transport !== 'unix' && !forwardingDisabled()) throw new Error('registry-forwarding-unconfirmed');
  const server = createRegistryGateway(config);
  // Bind only the private internal-interface address, never 0.0.0.0/::.
  if (config.transport === 'unix') {
    process.umask(0o077);
    server.listen('/relay-channel/registry.sock', () => process.stdout.write('{"ready":true}\n'));
  } else server.listen(8080, config.address, () => process.stdout.write('{"ready":true}\n'));
  const timer = setTimeout(() => { server.closeAllConnections(); server.close(); }, 600000);
  server.on('close', () => clearTimeout(timer));
  process.once('SIGTERM', () => { server.closeAllConnections(); server.close(); });
}
if (require.main === module) main().catch(() => { process.stderr.write('registry-gateway-failed\n'); process.exitCode = 1; });
module.exports = { createRegistryGateway, validRequest, forwardingDisabled };

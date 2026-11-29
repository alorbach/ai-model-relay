'use strict';

const assert = require('assert');
const http = require('http');
const { createServer } = require('../src/server');

const origin = 'http://127.0.0.1:8787';
const envelope = { request_id: 'encode-test', job_token: 'job', request_hash: 'hash' };
const headers = { Origin: origin, 'X-Alorbach-Bridge-Token': 'paired', 'Content-Type': 'application/json' };

function request(port, pathname, data, extra = {}, partial = false) {
	return new Promise((resolve, reject) => {
		const req = http.request({ hostname: '127.0.0.1', port, method: 'POST', path: pathname, headers: { ...headers, 'Content-Length': partial ? 10000 : Buffer.byteLength(data), ...extra } }, (res) => {
			let body = '';
			res.on('data', (chunk) => { body += chunk; });
			res.on('end', () => { resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(body) }); req.destroy(); });
		});
		req.setTimeout(3000, () => req.destroy(new Error('Route waited for a disabled upload body.')));
		req.on('error', reject);
		if (partial) req.flushHeaders();
		else req.end(data);
	});
}

(async () => {
	let encodeCalls = 0;
	let chatCalls = 0;
	const server = createServer({
		security: { MAX_BODY_BYTES: 12 * 1024 * 1024, normalizeOrigin: (value) => value || '', isLocalAddress: () => true, getPairing: () => ({ token: 'paired' }), validateBridgeToken: (value, token) => value === origin && token === 'paired' },
		// Neither an injected runner nor an installed/configured executable may
		// bypass the sandbox-only HTTP execution policy.
		localEncode: { validate: () => { encodeCalls++; return {}; }, run: () => { encodeCalls++; throw new Error('Host encoding is forbidden.'); } },
		encode: { executable: process.execPath },
		codex: { chat: async () => { chatCalls++; return { success: true, response: { text: 'legacy chat' } }; } },
		backends: {}, statusCache: {}, backgroundRefresh: false,
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const port = server.address().port;
	try {
		for (const pathname of ['/v1/relay/jobs/encode', '/v1/relay/jobs/encode/cancel']) {
			for (const extra of [{}, { 'Content-Type': 'video/mp4' }]) {
				for (const partial of [false, true]) {
					const rejection = await request(port, pathname, JSON.stringify({ ...envelope, payload: { source_mime_type: 'video/mp4', source_base64: 'c291cmNl' } }), extra, partial);
					assert.strictEqual(rejection.status, 503);
					assert.strictEqual(rejection.body.code, 'sandbox_backend_unavailable');
					assert.strictEqual(rejection.headers.connection, 'close');
				}
			}
		}
		for (const pathname of ['/v1/relay/jobs/encode', '/v1/relay/jobs/encode/cancel']) {
			const unpaired = await request(port, pathname, '', { 'X-Alorbach-Bridge-Token': 'wrong' }, true);
			assert.strictEqual(unpaired.status, 403, 'Disabled execution must enforce pairing before reading a body.');
			assert.strictEqual(unpaired.headers.connection, 'close', 'Authentication rejection must close unread uploads.');
			for (const tokenHeader of ['paired', 'wrong', '']) {
				const tokenInUrl = await request(port, pathname + '?bridge_token=url-secret-sentinel', '', { 'X-Alorbach-Bridge-Token': tokenHeader }, true);
				assert.strictEqual(tokenInUrl.status, 400, 'Encode must reject query tokens before authentication.');
				assert.strictEqual(tokenInUrl.headers.connection, 'close');
				assert.strictEqual(JSON.stringify(tokenInUrl.body).includes('url-secret-sentinel'), false, 'Query-token values must not be echoed.');
			}
		}
		assert.strictEqual(encodeCalls, 0);
		assert.strictEqual(server.jobManager.snapshot().running_count, 0);
		assert.strictEqual(server.jobManager.snapshot().queued_count, 0);
		const chat = await request(port, '/v1/chat', JSON.stringify({ ...envelope, request_id: 'legacy-chat', payload: { prompt: 'hello' } }));
		assert.strictEqual(chat.status, 200);
		assert.strictEqual(chat.body.success, true);
		assert.strictEqual(chatCalls, 1, 'Legacy execution must remain available.');
		console.log('sandbox-only encode route tests passed');
	} finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
})().catch((error) => { console.error(error); process.exitCode = 1; });

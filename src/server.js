'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const codex = require('./codex');
const { attachDebugHelp, publicRoute } = require('./debug-help');
const { JobManager, clampMaxConcurrent, publicJobsSnapshot } = require('./job-manager');
const mediaAnalysis = require('./media-analysis');
const musicAnalysis = require('./music-analysis');
const localUpscale = require('./local-upscale');
const localImage = require('./local-image');
const { createRenderCapabilities } = require('./render-capabilities');
const { createRenderUploadRoutes, renderUploadConfigFromEnv } = require('./render-upload-routes');
const { createRenderUrlImportRoutes } = require('./render-url-import-routes');
const { createBlenderRoutes, blenderConfigFromEnv } = require('./render-blender-routes');
const { createGlVideoRoutes } = require('./render-gl-video-routes');
const { createGlVideoSandbox } = require('./render-gl-video-sandbox');
const { createRemotionRoutes, remotionConfigFromEnv } = require('./render-remotion-routes');
const { createRemotionSandbox } = require('./render-remotion-sandbox');
const { createStartupRemotionProbe, APPROVED_REMOTION_PROBE_IMAGE_ID } = require('./operator-gpu-coordinator');
const { OPERATOR_REMOTION_GPU_PROBE_ENV, operatorRemotionProbeMode } = require('./remotion-probe-config');
const { OPERATOR_ASR_GPU_PROBE_ENV, OPERATOR_IMAGE_UPSCALE_GPU_PROBE_ENV, OPERATOR_MEDIA_GPU_PROBES_ENV } = require('./media-operator-probe-config');
const { createStartupMediaProbeBatch } = require('./media-operator-probe-batch');
const { runQueuedD3D12Probe, DRIVER_IMAGE, MESA25_DRIVER_IMAGE } = require('./remotion-d3d12-experiment');
const { createEncodeRoutes, encodeConfigFromEnv } = require('./encode-coordinator-routes');
const { createAsrRoutes, asrConfigFromEnv } = require('./asr-coordinator-routes');
const { createStartupAsrProbe } = require('./asr-legacy-operator-probe');
const { createUpscaleRoutes, upscaleConfigFromEnv } = require('./upscale-coordinator-routes');
const { createUpscaleImageRoutes, createOperatorImageUpscaleRoutes, imageUpscaleConfigFromEnv } = require('./upscale-image-routes');
const { operatorImageUpscaleConfigFromEnv } = require('./upscale-image-e2e');
const { createStartupImageUpscaleProbe } = require('./upscale-image-operator-probe');
const { RenderStorageBudget } = require('./render-storage-budget');
const { attachBridgeShutdown } = require('./bridge-shutdown');
const security = require('./security');
const { statusPageHtml } = require('./status-page');
const { resetTempDebugLogs } = require('./temp-debug-logs');
const { PRODUCT_NAME, SHORT_NAME, LEGACY_PRODUCT_NAME } = require('./brand');
const { createBackendRegistry, IMAGE_CAPABILITY_CONTRACT_VERSION } = require('./backend-registry');
const { expandWindowsEnvironmentVariables } = require('./local-cli');
const relaySettings = require('./relay-settings');
const { createAnthropicUsage } = require('./anthropic-usage');
const { createStatusCache } = require('./status-cache');
const packageInfo = require('../package.json');
const { appendLog, safeError, safeProcessSend } = require('./diagnostics');

// Only the listening Bridge's callback can issue a diagnostic session.
const serverD3D12Sessions = new WeakSet();
function claimServerD3D12QueueSession(session) {
	return serverD3D12Sessions.delete(session);
}

const STATUS_PAGE_COOKIE_NAME = 'ai_model_relay_status_page';
const STATUS_PAGE_COOKIE_PATH = '/v1/status';
const BRIDGE_ERROR_ORIGIN_NOT_PAIRED = 'origin_not_paired';
const FORWARDING_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'forwarded', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip', 'via', 'x-forwarded-server', 'x-original-host', 'x-host', 'x-forwarded-ssl', 'x-client-ip', 'fastly-client-ip', 'x-cluster-client-ip', 'x-azure-clientip', 'x-original-forwarded-for'];
let pairingCode = security.createPairingCode();
let persistentPairingCode = false;
let pairingCodePersistenceAvailable = false;
const pendingPairingCodeSaves = new Map();
let pairingCodeInitializationResolve = null;
const pairingCodeInitialization = typeof process.send === 'function'
	? new Promise((resolve) => { pairingCodeInitializationResolve = resolve; })
	: Promise.resolve();

function handleParentMessage(message) {
	if (!message || typeof message !== 'object') return;
	if (message.type === 'unpair') {
		for (const events of statusEventsInstances) events.closeOrigin(String(message.origin || ''));
		return;
	}
	if (message.type === 'initialize-pairing-code') {
		const configuredCode = String(message.pairingCode || '');
		persistentPairingCode = /^\d{6}$/.test(configuredCode);
		pairingCode = persistentPairingCode ? configuredCode : security.createPairingCode();
		pairingCodePersistenceAvailable = message.pairingCodePersistenceAvailable === true;
		if (pairingCodeInitializationResolve) {
			pairingCodeInitializationResolve();
			pairingCodeInitializationResolve = null;
		}
		return;
	}
	if (message.type === 'pairing-code-save-result') {
		const requestId = String(message.requestId || '');
		const pending = pendingPairingCodeSaves.get(requestId);
		if (!pending) return;
		pendingPairingCodeSaves.delete(requestId);
		clearTimeout(pending.timer);
		if (message.success === true) pending.resolve();
		else pending.reject(new Error(String(message.message || 'The pairing code could not be saved securely.')));
	}
}

if (typeof process.send === 'function') process.on('message', handleParentMessage);

function requestPersistentPairingCodeSave(code) {
	if (typeof process.send !== 'function' || !process.connected) {
		return Promise.reject(new Error('Persistent pairing codes require the AI Model Relay desktop app.'));
	}
	const requestId = crypto.randomUUID();
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			pendingPairingCodeSaves.delete(requestId);
			reject(new Error('Secure pairing-code storage did not respond.'));
		}, 10000);
		if (typeof timer.unref === 'function') timer.unref();
		pendingPairingCodeSaves.set(requestId, { resolve, reject, timer });
		try {
			process.send({ type: 'save-persistent-pairing-code', requestId, pairingCode: code }, (error) => {
				if (!error) return;
				pendingPairingCodeSaves.delete(requestId);
				clearTimeout(timer);
				reject(new Error('Secure pairing-code storage could not be reached.'));
			});
		} catch (error) {
			pendingPairingCodeSaves.delete(requestId);
			clearTimeout(timer);
			reject(new Error('Secure pairing-code storage could not be reached.'));
		}
	});
}

async function waitForPairingCodeInitialization() {
	if (typeof process.send !== 'function') return;
	let timer;
	await Promise.race([
		pairingCodeInitialization,
		new Promise((resolve) => {
			timer = setTimeout(resolve, 10000);
			if (typeof timer.unref === 'function') timer.unref();
		}),
	]);
	if (timer) clearTimeout(timer);
}

const faviconPath = path.join(__dirname, '..', 'assets', 'favicon.ico');

function maxConcurrentJobs(relay = relaySettings) {
	if (relay && typeof relay.resolved === 'function') {
		return clampMaxConcurrent(relay.resolved().runtime.max_concurrent_jobs);
	}
	return clampMaxConcurrent(process.env.ALORBACH_CODEX_MAX_CONCURRENT_JOBS || 2);
}

function sendJobState(jobManager) {
	safeProcessSend({ type: 'job-state', jobs: jobManager.snapshot() }, { logName: 'server' });
}

function sendJobStateSnapshot(snapshot) {
	safeProcessSend({ type: 'job-state', jobs: snapshot }, { logName: 'server' });
}

function sseHeaders(origin = '') {
	const headers = {
		'Content-Type': 'text/event-stream; charset=utf-8',
		'Cache-Control': 'no-store, no-transform',
		Connection: 'keep-alive',
		'X-Accel-Buffering': 'no',
	};
	if (origin) {
		headers['Access-Control-Allow-Origin'] = origin;
		headers['Access-Control-Allow-Credentials'] = 'true';
		headers['Access-Control-Allow-Headers'] = 'Content-Type, Prefer, X-Alorbach-Bridge-Token, X-Alorbach-Request-Id, X-Alorbach-Job-Token, X-Alorbach-Request-Hash, X-Alorbach-Upscale-Payload, X-Alorbach-Encode-Payload';
		headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
		headers['Access-Control-Allow-Private-Network'] = 'true';
		headers.Vary = 'Origin';
	}
	return headers;
}

const statusEventsInstances = new Set();
const PAIRING_RECHECK_MS = 1000;

function createStatusEvents(options = {}) {
	const clients = new Set();
	const jobsFor = options.jobsFor;
	const isPaired = options.isPaired;
	const maxBufferedBytes = Math.max(16 * 1024, Number(options.maxBufferedBytes || 2 * 1024 * 1024) || 2 * 1024 * 1024);
	function bufferedBytes(res) {
		return Number(res && res.writableLength || 0);
	}
	function remove(client, reason = '') {
		if (!client || client.closed) {
			return;
		}
		client.closed = true;
		if (client.heartbeatTimer) {
			clearInterval(client.heartbeatTimer);
			client.heartbeatTimer = null;
		}
		clients.delete(client);
		if (reason) {
			appendLog('server', 'Status event stream closed.', { reason });
		}
	}
	const events = {
		add(res, options = {}) {
			const client = {
				res,
				origin: String(options.origin || ''),
				jobsOrigin: String(options.jobsOrigin || ''),
				requirePaired: options.requirePaired === true,
				pairingCheckedAt: Date.now(),
				events: new Set(options.events || ['jobs']),
				heartbeatTimer: null,
				closed: false,
				includePairedOrigins: options.includePairedOrigins === true,
			};
			clients.add(client);
			res.on('close', () => remove(client));
			res.on('error', (error) => remove(client, error && error.message ? error.message : 'response error'));
			try {
				res.writeHead(200, sseHeaders(options.origin || ''));
				res.write('retry: 3000\n\n');
			} catch (error) {
				remove(client, error && error.message ? error.message : 'initial write failed');
				return;
			}
			for (const [event, payload] of options.initialEvents || []) {
				this.send(client, event, payload);
			}
			if (client.closed) {
				return;
			}
			client.heartbeatTimer = setInterval(() => {
				this.send(client, 'heartbeat', { time: new Date().toISOString() });
			}, 15000);
			if (typeof client.heartbeatTimer.unref === 'function') {
				client.heartbeatTimer.unref();
			}
		},
		broadcast(event, payload) {
			for (const client of clients) {
				this.send(client, event, payload);
			}
		},
		closeOrigin(origin) {
			const target = String(origin || '');
			if (!target) return;
			for (const client of clients) {
				if (client.origin !== target) continue;
				remove(client, 'origin unpaired or re-paired');
				try { client.res.end(); } catch (error) {}
			}
		},
		send(client, event, payload) {
			/* The pairing can be revoked outside the HTTP routes (for example from the
			 * tray), so a paired stream re-checks the store and closes once it is gone. */
			if (client.requirePaired && typeof isPaired === 'function' && Date.now() - client.pairingCheckedAt >= PAIRING_RECHECK_MS) {
				client.pairingCheckedAt = Date.now();
				let paired = true;
				try { paired = !!isPaired(client.origin); } catch (error) { paired = true; }
				if (!paired) {
					remove(client, 'pairing revoked');
					try { client.res.end(); } catch (error) {}
					return;
				}
			}
			if (!client.events.has(event) && event !== 'heartbeat') {
				return;
			}
			if (client.closed || client.res.destroyed || client.res.writableEnded) {
				remove(client);
				return;
			}
			let data;
			try {
				let outbound = payload;
				if (client.jobsOrigin && typeof jobsFor === 'function') {
					if (event === 'jobs') {
						outbound = jobsFor(client.jobsOrigin);
					} else if (event === 'status' && payload && payload.jobs) {
						outbound = { ...payload, jobs: jobsFor(client.jobsOrigin) };
					}
				}
				if (event === 'status' && outbound && outbound.bridge && !client.includePairedOrigins && Object.prototype.hasOwnProperty.call(outbound.bridge, 'paired_origins')) {
					outbound = { ...outbound, bridge: { ...outbound.bridge } };
					delete outbound.bridge.paired_origins;
				}
				data = JSON.stringify(outbound);
			} catch (error) {
				appendLog('server', 'Status event payload could not be serialized.', { event, error: safeError(error) });
				return;
			}
			try {
				if (bufferedBytes(client.res) > maxBufferedBytes) {
					remove(client, 'backpressure');
					try { client.res.destroy(); } catch (destroyError) {}
					return;
				}
				client.res.write(`event: ${event}\n`);
				const flushed = client.res.write(`data: ${data}\n\n`);
				if (flushed === false && bufferedBytes(client.res) > maxBufferedBytes) {
					remove(client, 'backpressure');
					try { client.res.destroy(); } catch (destroyError) {}
				}
			} catch (error) {
				remove(client, error && error.message ? error.message : 'write failed');
			}
		},
	};
	statusEventsInstances.add(events);
	return events;
}

function createJobManager(options = {}) {
	let manager = null;
	manager = new JobManager({
		maxConcurrent: options.maxConcurrent || maxConcurrentJobs(),
		onChange: options.onJobState || (() => sendJobState(manager)),
	});
	return manager;
}

function refererOrigin(req, bridgeSecurity) {
	try {
		return bridgeSecurity.normalizeOrigin(new URL(String(req.headers.referer || '')).origin);
	} catch (error) {
		return '';
	}
}

function corsOrigin(req, bridgeSecurity, options = {}) {
	const origin = exposeOrigin(req, bridgeSecurity);
	if (!origin) {
		return '';
	}
	if (isLocalPageOrigin(req, origin)) {
		return origin;
	}
	if (options.bootstrap) {
		return origin;
	}
	if (options.allowPaired === false) {
		return '';
	}
	if (!bridgeSecurity.getPairing(origin)) {
		return '';
	}
	if (req.method === 'OPTIONS' || options.requireToken === false) {
		return origin;
	}
	return bridgeSecurity.validateBridgeToken(origin, bridgeToken(req)) ? origin : '';
}

function isTrustedStatusViewer(req, bridgeSecurity) {
	const origin = exposeOrigin(req, bridgeSecurity);
	if (isLocalPageOrigin(req, origin) && origin) {
		return true;
	}
	if (!origin) {
		const referer = refererOrigin(req, bridgeSecurity);
		if (referer && isLocalPageOrigin(req, referer)) {
			return true;
		}
	}
	const pairedOrigin = pairedStatusPageOrigin(req, bridgeSecurity);
	return !!pairedOrigin;
}

function isLocalStatusViewer(req, bridgeSecurity) {
	const origin = exposeOrigin(req, bridgeSecurity);
	if (origin) {
		return isLocalPageOrigin(req, origin);
	}
	const referer = refererOrigin(req, bridgeSecurity);
	return !!(referer && isLocalPageOrigin(req, referer));
}

function isHttpsOrigin(origin) {
	try {
		return new URL(String(origin || '')).protocol === 'https:';
	} catch (error) {
		return false;
	}
}

function isPairedSameOriginReferer(req, bridgeSecurity, token = headerBridgeToken(req)) {
	if (exposeOrigin(req, bridgeSecurity)) return false;
	const referer = refererOrigin(req, bridgeSecurity);
	if (!referer) return false;
	const site = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
	if (site && site !== 'same-origin' && site !== 'none') return false;
	const host = String(req.headers.host || '').trim().toLowerCase();
	try {
		if (!host || new URL(referer).host.toLowerCase() !== host) return false;
	} catch (error) {
		return false;
	}
	return bridgeSecurity.validateBridgeToken(referer, token);
}

function isSecurePairedStatusViewer(req, bridgeSecurity) {
	const origin = exposeOrigin(req, bridgeSecurity);
	if (origin) {
		return isHttpsOrigin(origin) && bridgeSecurity.validateBridgeToken(origin, headerBridgeToken(req));
	}
	const referer = refererOrigin(req, bridgeSecurity);
	return !!(isHttpsOrigin(referer) && isPairedSameOriginReferer(req, bridgeSecurity));
}

function bridgeMetadata() {
	return {
		version: packageInfo.version,
		product_name: PRODUCT_NAME,
		short_name: SHORT_NAME,
		legacy_name: LEGACY_PRODUCT_NAME,
	};
}

function sendJson(res, statusCode, payload, origin, additionalHeaders = {}) {
	const headers = {
		'Content-Type': 'application/json',
		'Cache-Control': 'no-store',
	};
	if (origin) {
		headers['Access-Control-Allow-Origin'] = origin;
		headers['Access-Control-Allow-Credentials'] = 'true';
		headers['Access-Control-Allow-Headers'] = 'Content-Type, Prefer, X-Alorbach-Bridge-Token, X-Alorbach-Request-Id, X-Alorbach-Job-Token, X-Alorbach-Request-Hash, X-Alorbach-Upscale-Payload, X-Alorbach-Encode-Payload';
		headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
		headers['Access-Control-Allow-Private-Network'] = 'true';
		headers.Vary = 'Origin';
	}
	Object.assign(headers, additionalHeaders);
	res.writeHead(statusCode, headers);
	res.end(JSON.stringify(payload));
}

function sendHtml(res, statusCode, html) {
	res.writeHead(statusCode, {
		'Content-Type': 'text/html; charset=utf-8',
		'Cache-Control': 'no-store',
	});
	res.end(html);
}

function sendFavicon(res) {
	try {
		const icon = fs.readFileSync(faviconPath);
		res.writeHead(200, {
			'Content-Type': 'image/x-icon',
			'Content-Length': icon.length,
			'Cache-Control': 'public, max-age=86400',
			'X-Content-Type-Options': 'nosniff',
		});
		res.end(icon);
	} catch (error) {
		res.writeHead(404, { 'Cache-Control': 'no-store' });
		res.end();
	}
}

function sendArtifact(res, artifact, origin) {
	const headers = {
		'Content-Type': artifact.mime_type,
		'Content-Length': artifact.bytes.length,
		'Cache-Control': 'no-store',
		'Content-Disposition': 'inline',
		'X-Content-Type-Options': 'nosniff',
	};
	if (origin) {
		headers['Access-Control-Allow-Origin'] = origin;
		headers['Access-Control-Allow-Credentials'] = 'true';
		headers['Access-Control-Allow-Private-Network'] = 'true';
		headers.Vary = 'Origin';
	}
	res.writeHead(200, headers);
	res.end(artifact.bytes);
}

function sendErrorJson(req, res, statusCode, payload, origin, options = {}) {
	sendJson(res, statusCode, attachDebugHelp(req, payload, {
		...options,
		statusCode,
	}), origin);
}

function readBody(req, maxBytes) {
	return new Promise((resolve, reject) => {
		let body = '';
		let size = 0;
		let rejected = false;
		req.setEncoding('utf8');
		req.on('data', (chunk) => {
			size += Buffer.byteLength(chunk, 'utf8');
			if (size > maxBytes) {
				if (!rejected) {
					rejected = true;
					req.pause();
					const error = new Error('Request body is too large.');
					error.statusCode = 413;
					reject(error);
				}
				return;
			}
			body += chunk;
		});
		req.on('end', () => {
			if (rejected) {
				return;
			}
			if (!body.trim()) {
				resolve({});
				return;
			}
			try {
				resolve(JSON.parse(body));
			} catch (error) {
				reject(new Error('Request body was not valid JSON.'));
			}
		});
		req.on('error', (error) => {
			if (!rejected) {
				reject(error);
			}
		});
		req.once('aborted', () => reject(new Error('Request upload was aborted.')));
	});
}

/** Read a bounded opaque PNG/JPEG/WebP body without applying the JSON limit. */
function readBinaryBody(req, maxBytes) {
	return new Promise((resolve, reject) => {
		const chunks = []; let size = 0; let rejected = false;
		req.on('data', (chunk) => {
			if (rejected) return;
			size += chunk.length;
			if (size > maxBytes) {
				rejected = true;
				req.pause();
				const error = new Error('Binary transfer exceeds the local upscale limit.');
				error.statusCode = 413;
				reject(error);
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => { if (!rejected) resolve(Buffer.concat(chunks)); });
		req.on('error', (error) => { if (!rejected) reject(error); });
		req.once('aborted', () => reject(new Error('Binary upload was aborted.')));
	});
}

function decodeUpscalePayload(value) {
	try {
		const encoded = String(value || '').trim();
		if (!encoded || encoded.length > 16384 || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
		const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
	} catch (error) { return null; }
}

function withoutArtifact(result) {
	if (!result || typeof result !== 'object') return result;
	const { artifact, ...safe } = result;
	return safe;
}

function exposeOrigin(req, bridgeSecurity) {
	return bridgeSecurity.normalizeOrigin(req.headers.origin || '');
}

function headerBridgeToken(req) {
	return String(req.headers['x-alorbach-bridge-token'] || '').trim();
}

function bridgeToken(req) {
	const header = headerBridgeToken(req);
	if (header) return header;
	try {
		return String(new URL(req.url, 'http://127.0.0.1').searchParams.get('bridge_token') || '').trim();
	} catch (error) {
		return '';
	}
}

function transcriptionOwnerHash(token, body) {
	if ([body?.request_id, body?.job_token, body?.request_hash].some((value) => typeof value !== 'string' || !value)) return '';
	return crypto.createHash('sha256').update(JSON.stringify([token, body.job_token, body.request_hash])).digest('hex');
}

function cookieValue(req, name) {
	for (const part of String(req.headers.cookie || '').split(';')) {
		const separator = part.indexOf('=');
		if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
		try {
			return decodeURIComponent(part.slice(separator + 1).trim());
		} catch (error) {
			return '';
		}
	}
	return '';
}

function statusPageCookie(token) {
	return `${STATUS_PAGE_COOKIE_NAME}=${encodeURIComponent(String(token || ''))}; Path=${STATUS_PAGE_COOKIE_PATH}; Max-Age=31536000; HttpOnly; Secure; SameSite=Strict`;
}

function clearStatusPageCookie() {
	return `${STATUS_PAGE_COOKIE_NAME}=; Path=${STATUS_PAGE_COOKIE_PATH}; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
}

function pairedStatusPageOrigin(req, bridgeSecurity) {
	const origin = exposeOrigin(req, bridgeSecurity);
	const explicitToken = headerBridgeToken(req);
	if (origin && explicitToken && bridgeSecurity.validateBridgeToken(origin, explicitToken)) {
		return origin;
	}
	const cookieToken = cookieValue(req, STATUS_PAGE_COOKIE_NAME);
	if (origin && isHttpsOrigin(origin) && bridgeSecurity.validateBridgeToken(origin, cookieToken)) {
		return origin;
	}
	if (origin) return '';
	const referer = refererOrigin(req, bridgeSecurity);
	if (!referer || !isHttpsOrigin(referer)) return '';
	if (!isPairedSameOriginReferer(req, bridgeSecurity, explicitToken) && !isPairedSameOriginReferer(req, bridgeSecurity, cookieToken)) return '';
	return referer;
}

/* Status-page routes added for paired remote pages accept the token only in the
 * header or the cookie. Older WordPress/plugin routes keep ?bridge_token=. */
function rejectQueryToken(req, res, url, what) {
	if (!url.searchParams.has('bridge_token')) return false;
	sendErrorJson(req, res, 400, { success: false, message: `Pairing tokens must not be sent in the ${what} URL.` });
	return true;
}

function requirePairing(req, res, bridgeSecurity) {
	const origin = exposeOrigin(req, bridgeSecurity);
	const token = bridgeToken(req);
	const allowedOrigin = origin && bridgeSecurity.getPairing(origin) ? origin : corsOrigin(req, bridgeSecurity);
	if (!origin || !bridgeSecurity.validateBridgeToken(origin, token)) {
		sendErrorJson(req, res, 403, { success: false, code: BRIDGE_ERROR_ORIGIN_NOT_PAIRED, message: 'This browser origin is not paired with AI Model Relay.' }, allowedOrigin);
		return null;
	}
	return origin;
}

function modelFromPayload(payload, fallback) {
	return String((payload && payload.model) || fallback || 'codex-local:auto');
}

function capabilitiesPayload(context) {
	const frontend_interfaces = {
		legacy_v1: true,
		relay_v1: true,
		legacy_routes: ['/v1/status', '/v1/capabilities', '/v1/models', '/v1/chat', '/v1/images', '/v1/transcribe', '/v1/media/analyze', '/v1/music/analyze'],
		relay_routes: ['/v1/relay/status', '/v1/relay/capabilities', '/v1/relay/models', '/v1/relay/jobs/chat', '/v1/relay/jobs/images', '/v1/relay/jobs/upscale', '/v1/relay/jobs/transcribe', '/v1/relay/jobs/videos', '/v1/relay/jobs/media/analyze', '/v1/relay/jobs/music/analyze',
			'/v1/relay/render/capabilities', '/v1/relay/render/uploads', '/v1/relay/render/uploads/multipart', '/v1/relay/render/import-url',
			'/v1/relay/jobs/render/blender', '/v1/relay/jobs/render/remotion', '/v1/relay/jobs/encode', '/v1/relay/jobs/asr', '/v1/relay/jobs/render/upscale'],
		status_test_route: '/v1/relay/test',
		local_status_test_route: '/v1/relay/test',
	};
	if (context.statusCache) {
		return { ...context.statusCache.capabilities(), product: { name: PRODUCT_NAME, short_name: SHORT_NAME, legacy_name: LEGACY_PRODUCT_NAME }, bridge: { version: packageInfo.version }, frontend_interfaces };
	}
	const codexCapabilities = context.codex.capabilities ? context.codex.capabilities() : { success: true, bridge_features: {} };
	return {
		success: true,
		product: {
			name: PRODUCT_NAME,
			short_name: SHORT_NAME,
			legacy_name: LEGACY_PRODUCT_NAME,
		},
		bridge: {
			version: packageInfo.version,
		},
		codex: codexCapabilities.codex || {},
		asr: codexCapabilities.asr || {},
		features: codexCapabilities.bridge_features || {},
		backends: context.backends.capabilities(),
		frontend_interfaces,
		media_analysis: context.mediaAnalysis.capabilities ? context.mediaAnalysis.capabilities() : { enabled: false },
		music_analysis: context.musicAnalysis.capabilities ? context.musicAnalysis.capabilities() : { enabled: false },
	};
}

function statusPayload(context, options = {}) {
	const includePairedOrigins = options.includePairedOrigins === true;
	const includeDiagnostics = options.includeDiagnostics !== false;
	let jobsSnapshot = context.jobManager.snapshot(String(options.jobsOrigin || ''));
	if (options.hideJobs) {
		jobsSnapshot = { ...jobsSnapshot, running_count: 0, queued_count: 0, active: [], queued: [], recent: [] };
	}
	const jobs = includeDiagnostics ? jobsSnapshot : publicJobsSnapshot(jobsSnapshot);
	if (context.statusCache) {
		const cachedStatus = context.statusCache.status();
		const cached = includeDiagnostics ? cachedStatus : publicStatusProjection(cachedStatus);
		const bridge = {
			...bridgeMetadata(),
			...(cached.bridge || {}),
			...bridgeMetadata(),
		};
		if (includePairedOrigins) {
			bridge.paired_origins = Object.keys(context.security.getPairings());
		} else {
			delete bridge.paired_origins;
		}
		return { ...cached, bridge, jobs };
	}
	const checkedStatus = context.codex.checkStatus();
	const status = includeDiagnostics ? checkedStatus : publicStatusProjection(checkedStatus);
	const bridge = bridgeMetadata();
	if (includePairedOrigins) {
		bridge.paired_origins = Object.keys(context.security.getPairings());
	}
	return {
		...status,
		bridge,
		asr: context.codex.asrStatus ? context.codex.asrStatus() : {},
		music_analysis: context.musicAnalysis.capabilities ? context.musicAnalysis.capabilities() : {},
		jobs,
	};
}

function publicStatusProjection(status) {
	if (!status || typeof status !== 'object') {
		return status;
	}
	const { details, ...publicStatus } = status;
	return publicStatus;
}

function modelsPayload(context) {
	const modelPayload = context.codex.models();
	modelPayload.models = modelPayload.models || {};
	const backendModels = context.backends.models();
	const backendDrivers = context.backends.capabilities ? context.backends.capabilities() : [];
	modelPayload.models.relay = backendModels.map((model) => model.id);
	/* Image clients look up both the model id and the driver id (entry.backend,
	 * e.g. grok-cli) inside this same backends array. Publish models first so a
	 * naive includes(grok-cli) search hits model-relay:grok-cli:image before the
	 * driver record, which is not a complete image capability contract. */
	modelPayload.backends = [...backendModels, ...backendDrivers];
	modelPayload.image_capability_contract_version = IMAGE_CAPABILITY_CONTRACT_VERSION;
	modelPayload.image_capability_minimum_relay_version = '1.0.10';
	modelPayload.bridge = { ...(modelPayload.bridge || {}), version: packageInfo.version };
	return modelPayload;
}

function relayPayloadFor(context, jobType, payload = {}) {
	const requested = payload && typeof payload === 'object' ? payload : {};
	const explicit = String(requested.model || '').trim() || String(requested.provider || requested.backend || '').trim();
	const provider = String(requested.provider || requested.backend || '').trim();
	const defaultUpscale = jobType === 'upscale' && Number(requested.scale) === 4 && !String(requested.model || '').trim() && (!provider || provider === 'local-upscale');
	const model = defaultUpscale ? 'model-relay:local-upscale:realesrgan-x4plus' : (explicit ? String(requested.model || '').trim() : context.relaySettings.settings().defaults[jobType]);
	const resolvedPayload = defaultUpscale || !explicit ? { ...requested, model } : requested;
	const resolved = context.backends.resolve
		? context.backends.resolve(jobType, resolvedPayload)
		: (() => {
			const driver = context.backends.getDriver(jobType, resolvedPayload);
			const capabilities = driver && driver.capabilities ? driver.capabilities() : null;
			return driver && capabilities && capabilities.ready && (driver.job_types || []).includes(jobType) ? { driver, capabilities } : { error: { success: false, category: 'configuration', code: 'backend_unavailable', message: `Selected provider is unavailable: ${model || requested.provider || requested.backend}.` } };
		})();
	if (resolved.error) {
		const rewriteDefault = !explicit && resolved.error.category !== 'validation';
		const code = rewriteDefault ? 'relay_default_unavailable' : resolved.error.code;
		return { error: { ...resolved.error, code, message: rewriteDefault ? `Configured default for ${jobType} is unavailable: ${model}. ${resolved.error.message}` : resolved.error.message } };
	}
	return { payload: resolved.payload || resolvedPayload, resolved };
}

const CHAT_TEST_MAX_PROMPT_CHARS = 8000;
const CHAT_TEST_MAX_SYSTEM_CHARS = 4000;
const CHAT_TEST_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const CHAT_TEST_DEFAULT_MAX_TOKENS = 256;
const CHAT_TEST_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

function chatTestValidationError(message) {
	return { success: false, category: 'validation', message };
}

// Builds the single-turn chat payload for the local status-page chat test, or returns { error }.
function chatTestPayloadFrom(body) {
	const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
	if (!prompt) return { error: chatTestValidationError('Enter a test prompt to run a chat test.') };
	if (prompt.length > CHAT_TEST_MAX_PROMPT_CHARS) return { error: chatTestValidationError(`The chat test prompt is limited to ${CHAT_TEST_MAX_PROMPT_CHARS} characters.`) };
	const system = body.system === undefined || body.system === null ? '' : body.system;
	if (typeof system !== 'string') return { error: chatTestValidationError('The chat test system prompt must be text.') };
	if (system.trim().length > CHAT_TEST_MAX_SYSTEM_CHARS) return { error: chatTestValidationError(`The chat test system prompt is limited to ${CHAT_TEST_MAX_SYSTEM_CHARS} characters.`) };
	let maxTokens = CHAT_TEST_DEFAULT_MAX_TOKENS;
	if (body.max_tokens !== undefined && body.max_tokens !== null && body.max_tokens !== '') {
		const parsed = typeof body.max_tokens === 'number' ? body.max_tokens : (typeof body.max_tokens === 'string' && /^\d+$/.test(body.max_tokens.trim()) ? Number(body.max_tokens.trim()) : NaN);
		if (!Number.isInteger(parsed) || parsed < 16 || parsed > 4096) return { error: chatTestValidationError('The chat test max_tokens value must be an integer from 16 to 4096.') };
		maxTokens = parsed;
	}
	let effort = '';
	if (body.effort !== undefined && body.effort !== null && body.effort !== '') {
		effort = String(body.effort).trim().toLowerCase();
		if (!CHAT_TEST_EFFORTS.has(effort)) return { error: chatTestValidationError('The chat test effort must be low, medium, high, xhigh, or max.') };
	}
	let userContent = prompt;
	let imageType = '';
	if (body.image_data_url !== undefined && body.image_data_url !== null && body.image_data_url !== '') {
		const match = typeof body.image_data_url === 'string' ? /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(body.image_data_url.trim()) : null;
		if (!match) return { error: chatTestValidationError('The chat test image must be a base64 PNG, JPEG, WebP, or GIF data URL.') };
		imageType = match[1];
		const encoded = match[2];
		const decodedBytes = Math.floor(encoded.length * 3 / 4) - (encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0);
		if (decodedBytes > CHAT_TEST_MAX_IMAGE_BYTES) return { error: chatTestValidationError('The chat test image is limited to 5 MB.') };
		userContent = [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: body.image_data_url.trim() } }];
	}
	const messages = [];
	if (system.trim()) messages.push({ role: 'system', content: system.trim() });
	messages.push({ role: 'user', content: userContent });
	return { messages, max_tokens: maxTokens, effort, image_type: imageType };
}

function validLocalTestRequestId(value) {
	const requestId = String(value || '').trim();
	if (!requestId) return '';
	return /^status-test-[a-z0-9][a-z0-9-]{7,127}$/i.test(requestId) ? requestId : null;
}

function workflowForJob(jobType, provider) {
	const key = `${provider || ''}:${jobType}`;
	const workflows = {
		'codex-cli:images': 'image-generation',
		'codex-cli:chat': 'Codex chat',
		'codex-cli:media.analyze': 'media analysis',
		'grok-cli:images': 'Grok Imagine: image_gen',
		'grok-cli:videos': 'Grok Imagine: image_to_video',
		'grok-cli:chat': 'Grok chat',
		'antigravity-cli:images': 'Antigravity: generate_image',
		'antigravity-cli:media.analyze': 'Antigravity media analysis',
		'antigravity-cli:chat': 'Antigravity chat',
		'cursor-cli:chat': 'Cursor Agent',
		'local-asr:transcribe': 'Local ASR',
		'local-image:images': 'Local Qwen-Image',
		'music-analysis:music.analyze': 'Local music analysis',
		'xai-api:chat': 'xAI Chat Completions API',
		'xai-api:transcribe': 'xAI Speech-to-Text API',
		'xai-api:images': 'xAI Imagine images',
		'xai-api:videos': 'xAI Imagine video',
		'openai-api:images': 'OpenAI Images API',
		'api-key-chat:chat': 'Chat Completions API',
	};
	return workflows[key] || '';
}

function jobDisplayMeta(context, jobType, payload, fallbackProvider = '', fallbackLabel = '', resolved = null) {
	const driver = resolved && resolved.driver || (context.backends && context.backends.getDriver ? context.backends.getDriver(jobType, payload || {}) : null);
	const provider = driver && driver.id || fallbackProvider;
	return {
		provider,
		providerLabel: driver && driver.label || fallbackLabel,
		workflow: workflowForJob(jobType, provider),
	};
}

function errorStatusForResult(result) {
	if (result && result.category === 'validation') {
		return 400;
	}
	if (result && (result.category === 'cancelled' || result.category === 'busy' || result.code === 'setup_busy')) {
		return 409;
	}
	if (result && result.category === 'rate_limit') {
		return 429;
	}
	if (result && result.category === 'timeout') {
		return 504;
	}
	if (result && result.category === 'configuration') {
		return 503;
	}
	return 500;
}

const STATUS_PAGE_MUTATORS = new Set([
	'/v1/asr/settings',
	'/v1/asr/setup',
	'/v1/upscale/settings',
	'/v1/upscale/setup',
	'/v1/image/settings',
	'/v1/image/setup',
	'/v1/music-analysis/settings',
	'/v1/music-analysis/setup',
	'/v1/relay/settings',
	'/v1/relay/refresh',
	'/v1/relay/test',
	'/v1/relay/jobs/images/cancel',
	'/v1/relay/pairing-code',
]);
const STATUS_BOOTSTRAP_PATHS = new Set([
	'/v1/status',
	'/v1/relay/status',
	'/v1/capabilities',
	'/v1/relay/capabilities',
	'/v1/pair',
]);
const setupLocks = new Set();

/* A request is only treated as coming from the local user when it reached the
 * loopback listener directly. A reverse proxy or tunnel on this machine can
 * rewrite Host to 127.0.0.1 and a remote client controls Origin and Referer, so
 * neither header proves locality. Proxies add forwarding headers; requests that
 * carry them (or that do not arrive from a loopback peer) must pair instead. */
function isForwardedRequest(req) {
	const headers = req && req.headers || {};
	return FORWARDING_HEADERS.some((name) => headers[name] !== undefined);
}

function isLoopbackSocket(req) {
	const address = String(req && req.socket && req.socket.remoteAddress || '').trim().toLowerCase();
	return address === '::1' || address === '127.0.0.1' || /^(::ffff:)?127\.\d+\.\d+\.\d+$/.test(address);
}

function isLocalPageOrigin(req, origin) {
	if (!origin) return false;
	if (isForwardedRequest(req) || !isLoopbackSocket(req)) return false;
	let parsed;
	try { parsed = new URL(origin); } catch (error) { return false; }
	if (parsed.protocol !== 'http:') return false;
	const localHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
	if (!localHosts.has(parsed.hostname)) return false;
	const hostHeader = String(req.headers.host || '').trim();
	if (!hostHeader) return false;
	let requestHost;
	try { requestHost = new URL(`http://${hostHeader}`); } catch (error) { return false; }
	const originPort = parsed.port || (parsed.protocol === 'http:' ? '80' : '443');
	const requestPort = requestHost.port || '80';
	return localHosts.has(requestHost.hostname) && originPort === requestPort;
}

function isLoopbackHttpOrigin(req, origin) {
	let parsed;
	let requestHost;
	try {
		parsed = new URL(String(origin || ''));
		requestHost = new URL(`http://${String(req.headers.host || '').trim()}`);
	} catch (error) {
		return false;
	}
	if (parsed.protocol !== 'http:') return false;
	const localHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
	return localHosts.has(parsed.hostname.toLowerCase()) && localHosts.has(requestHost.hostname.toLowerCase());
}

function requireLocalPageOrigin(req, res, origin) {
	if (isLocalPageOrigin(req, origin)) return true;
	sendErrorJson(req, res, 403, { success: false, message: 'Status-page install and settings are only accepted from the local Relay page.' });
	return false;
}

function pairingLimiterFor(context, req, requesterOrigin, targetOrigin) {
	const address = String(req.socket && req.socket.remoteAddress || '').trim() || 'unknown';
	const key = context.persistPairingFailures ? address : [address, requesterOrigin || '-', targetOrigin || '-'].join('|');
	if (!context.pairingLimiters) {
		context.pairingLimiters = new Map();
	}
	const existing = context.pairingLimiters.get(key);
	if (existing) {
		return existing;
	}
	while (context.pairingLimiters.size >= 256) {
		const oldest = context.pairingLimiters.keys().next().value;
		if (oldest === undefined) break;
		context.pairingLimiters.delete(oldest);
	}
	const createLimiter = context.security && typeof context.security.createPairingLimiter === 'function'
		? context.security.createPairingLimiter
		: security.createPairingLimiter;
	const limiter = createLimiter({ persistent: context.persistPairingFailures === true });
	context.pairingLimiters.set(key, limiter);
	return limiter;
}

function acquireSetupLock(key) {
	if (setupLocks.has(key)) return false;
	setupLocks.add(key);
	return true;
}

function releaseSetupLock(key) {
	setupLocks.delete(key);
}

async function withSetupLock(key, work) {
	if (!acquireSetupLock(key)) {
		return { success: false, category: 'busy', code: 'setup_busy', message: 'Another model install is already running. Wait for it to finish, then retry.' };
	}
	try {
		return await work();
	} finally {
		releaseSetupLock(key);
	}
}

async function route(req, res, context) {
	const bridgeSecurity = context.security;
	const codexAdapter = context.codex;
	const jobManager = context.jobManager;
	const origin = exposeOrigin(req, bridgeSecurity);
	if (!bridgeSecurity.isLocalAddress(req)) {
		sendErrorJson(req, res, 403, { success: false, message: 'AI Model Relay only accepts localhost requests.' });
		return;
	}

	const url = new URL(req.url, 'http://127.0.0.1');
	if (await context.operatorImageUpscaleRoutes.handle(req, res, url)) return;
	if (await context.renderUploads.handle(req, res, url)) return;
	if (await context.renderUrlImports.handle(req, res, url)) return;
	if (await context.blenderRoutes.handle(req, res, url)) return;
	if (await context.glVideoRoutes.handle(req, res, url)) return;
	if (await context.remotionRoutes.handle(req, res, url)) return;
	// Preserve the existing disabled-encode response contract for legacy POSTs.
	const disabledLegacyEncode = req.method === 'POST' && !context.encodeRoutes.availability().enabled &&
		['/v1/relay/jobs/encode', '/v1/relay/jobs/encode/cancel'].includes(url.pathname);
	if (!disabledLegacyEncode && await context.encodeRoutes.handle(req, res, url)) return;
	if (await context.asrRoutes.handle(req, res, url)) return;
	const legacyImageUpscale = req.method === 'POST' && url.pathname === '/v1/relay/jobs/upscale' &&
		['image/png', 'image/jpeg', 'image/webp'].includes(String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase());
	if (!legacyImageUpscale && await context.upscaleRoutes.handle(req, res, url)) return;
	if (await context.imageUpscaleRoutes.handle(req, res, url)) return;
	if (req.method === 'GET' && url.pathname === '/v1/relay/render/capabilities') {
		if (rejectQueryToken(req, res, url, 'render capabilities')) return;
		const pairedOrigin = requirePairing(req, res, bridgeSecurity);
		if (!pairedOrigin) return;
		if (url.search) { sendErrorJson(req, res, 400, { success: false, category: 'validation', message: 'Render capabilities accepts no query parameters.' }, pairedOrigin); return; }
		sendJson(res, 200, { ...await context.renderCapabilities.snapshot(), blender_sandbox: context.blenderRoutes.availability(), gl_video_sandbox: await context.glVideoRoutes.capabilities(pairedOrigin, bridgeToken(req)), remotion_sandbox: context.remotionRoutes.availability(), encode_sandbox: context.encodeRoutes.availability(), asr_sandbox: context.asrRoutes.availability(), upscale_sandbox: context.upscaleRoutes.availability(), image_upscale_sandbox: context.imageUpscaleRoutes.availability() }, pairedOrigin);
		return;
	}
	if (req.method === 'OPTIONS') {
		if (STATUS_PAGE_MUTATORS.has(url.pathname)) {
			if (url.pathname === '/v1/relay/test') {
				const allowedOrigin = corsOrigin(req, bridgeSecurity);
				if (!allowedOrigin) {
					sendErrorJson(req, res, 403, { success: false, message: 'Provider tests require a paired status-page origin.' });
					return;
				}
				sendJson(res, 204, {}, allowedOrigin);
				return;
			}
			if (!isLocalPageOrigin(req, origin)) {
				sendErrorJson(req, res, 403, { success: false, message: 'Status-page install and settings are only accepted from the local Relay page.' });
				return;
			}
			sendJson(res, 204, {}, origin);
			return;
		}
		if (STATUS_BOOTSTRAP_PATHS.has(url.pathname)) {
			sendJson(res, 204, {}, corsOrigin(req, bridgeSecurity, { bootstrap: true }));
			return;
		}
		sendJson(res, 204, {}, corsOrigin(req, bridgeSecurity));
		return;
	}
	if (req.method === 'GET' && url.pathname === '/favicon.ico') {
		sendFavicon(res);
		return;
	}
	if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/status')) {
		sendHtml(res, 200, statusPageHtml());
		return;
	}
	const artifactMatch = url.pathname.match(/^\/v1\/status\/jobs\/(\d+)\/artifacts\/(\d+)$/);
	if (req.method === 'GET' && artifactMatch) {
		if (url.searchParams.has('bridge_token')) {
			sendErrorJson(req, res, 400, { success: false, message: 'Pairing tokens must not be sent in the artifact URL.' });
			return;
		}
		const localViewer = isLocalStatusViewer(req, bridgeSecurity);
		const pairedOrigin = localViewer ? '' : pairedStatusPageOrigin(req, bridgeSecurity) || requirePairing(req, res, bridgeSecurity);
		if (!localViewer && !pairedOrigin) return;
		const artifact = jobManager.artifact(artifactMatch[1], artifactMatch[2], pairedOrigin);
		if (!artifact) {
			sendJson(res, 404, { success: false, message: 'Generated job artifact was not found.' }, pairedOrigin || undefined);
			return;
		}
		sendArtifact(res, artifact, pairedOrigin || undefined);
		return;
	}
	const relayArtifactMatch = url.pathname.match(/^\/v1\/relay\/jobs\/([^/]+)\/artifact$/);
	if (req.method === 'GET' && relayArtifactMatch) {
		if (rejectQueryToken(req, res, url, 'artifact')) return;
		const pairedOrigin = requirePairing(req, res, bridgeSecurity);
		if (!pairedOrigin) return;
		const artifact = jobManager.artifactByRequestId(relayArtifactMatch[1], pairedOrigin);
		if (!artifact) {
			sendJson(res, 404, { success: false, message: 'Generated job artifact was not found.' }, pairedOrigin);
			return;
		}
		sendArtifact(res, artifact, pairedOrigin);
		return;
	}

	if (req.method === 'GET' && url.pathname === '/v1/relay/providers/anthropic/usage') {
		if (rejectQueryToken(req, res, url, 'usage')) return;
		const trusted = isLocalStatusViewer(req, bridgeSecurity) || isSecurePairedStatusViewer(req, bridgeSecurity);
		if (!trusted) {
			sendErrorJson(req, res, 403, { success: false, code: BRIDGE_ERROR_ORIGIN_NOT_PAIRED, message: 'Claude API usage requires a local or paired status-page viewer.' });
			return;
		}
		const allowedOrigin = corsOrigin(req, bridgeSecurity);
		try {
			const force = /^(1|true|yes)$/i.test(url.searchParams.get('refresh') || '');
			sendJson(res, 200, await context.anthropicUsage.report({ force }), allowedOrigin);
		} catch (error) {
			sendJson(res, 500, { success: false, message: error && error.message || 'Claude API usage could not be read.' }, allowedOrigin);
		}
		return;
	}

	if (req.method === 'GET' && url.pathname === '/v1/relay/pairing-code') {
		if (!isLocalStatusViewer(req, bridgeSecurity)) {
			sendErrorJson(req, res, 403, { success: false, message: 'Pairing settings are only available to the local Relay user.' });
			return;
		}
		sendJson(res, 200, {
			success: true,
			persistent: persistentPairingCode,
			persistence_available: context.pairingCodePersistenceAvailable,
		});
		return;
	}

	if (req.method === 'GET' && (url.pathname === '/v1/status' || url.pathname === '/v1/relay/status')) {
		const trusted = isTrustedStatusViewer(req, bridgeSecurity);
		const localViewer = isLocalStatusViewer(req, bridgeSecurity);
		const status = statusPayload(context, {
			includePairedOrigins: localViewer,
			includeDiagnostics: trusted,
			jobsOrigin: localViewer || !trusted ? '' : pairedStatusPageOrigin(req, bridgeSecurity),
			hideJobs: !localViewer && !trusted,
		});
		sendJson(res, status.success ? 200 : 503, status, corsOrigin(req, bridgeSecurity, { bootstrap: true }));
		return;
	}

	if (req.method === 'GET' && (url.pathname === '/v1/capabilities' || url.pathname === '/v1/relay/capabilities')) {
		sendJson(res, 200, capabilitiesPayload(context), corsOrigin(req, bridgeSecurity, { bootstrap: true }));
		return;
	}

	if (req.method === 'GET' && url.pathname === '/v1/asr/settings') {
		const payload = context.codex.asrSettings ? context.codex.asrSettings({ refresh: url.searchParams.get('refresh') === '1' }) : { success: false, message: 'ASR settings are unavailable.' };
		sendJson(res, payload.success === false ? 500 : 200, payload, corsOrigin(req, bridgeSecurity));
		return;
	}
	if (req.method === 'GET' && url.pathname === '/v1/music-analysis/settings') {
		const payload = context.musicAnalysis.publicSettings ? context.musicAnalysis.publicSettings({ refresh: url.searchParams.get('refresh') === '1' }) : { success: false, message: 'Music analysis settings are unavailable.' };
		sendJson(res, payload.success === false ? 500 : 200, payload, corsOrigin(req, bridgeSecurity));
		return;
	}
	if (req.method === 'GET' && url.pathname === '/v1/upscale/settings') {
		const payload = context.localUpscale.publicSettings ? context.localUpscale.publicSettings() : { success: false, message: 'Local upscale settings are unavailable.' };
		sendJson(res, payload.success === false ? 500 : 200, payload, corsOrigin(req, bridgeSecurity));
		return;
	}
	if (req.method === 'GET' && url.pathname === '/v1/image/settings') {
		const payload = context.localImage && context.localImage.publicSettings ? context.localImage.publicSettings() : { success: false, message: 'Local image settings are unavailable.' };
		sendJson(res, payload.success === false ? 500 : 200, payload, corsOrigin(req, bridgeSecurity));
		return;
	}
	if (req.method === 'GET' && url.pathname === '/v1/relay/settings') {
		const settings = context.relaySettings.publicSettings
			? context.relaySettings.publicSettings()
			: context.relaySettings.settings();
		sendJson(res, 200, {
			success: true,
			settings,
			listen_port: context.listenPort || Number(process.env.ALORBACH_CODEX_BRIDGE_PORT || 8765),
			models: context.backends.models(),
			backends: context.backends.capabilities(),
		}, corsOrigin(req, bridgeSecurity));
		return;
	}

	if (req.method === 'GET' && url.pathname === '/v1/status/events') {
		if (!isLocalStatusViewer(req, bridgeSecurity)) {
			sendErrorJson(req, res, 403, { success: false, message: 'Remote status pages must use the paired /v1/status/stream endpoint.' }, corsOrigin(req, bridgeSecurity));
			return;
		}
		context.statusEvents.add(res, {
			includePairedOrigins: true,
			events: ['status', 'capabilities', 'jobs'],
			initialEvents: [
				['status', statusPayload(context, { includePairedOrigins: true, includeDiagnostics: true })],
				['capabilities', capabilitiesPayload(context)],
				['jobs', jobManager.snapshot()],
			],
		});
		return;
	}

	if (req.method === 'GET' && url.pathname === '/v1/status/stream') {
		if (url.searchParams.has('bridge_token')) {
			sendErrorJson(req, res, 400, { success: false, message: 'Pairing tokens must not be sent in the status stream URL.' });
			return;
		}
		const pairedOrigin = pairedStatusPageOrigin(req, bridgeSecurity) || requirePairing(req, res, bridgeSecurity);
		if (!pairedOrigin) {
			return;
		}
		const jobsOrigin = isLocalStatusViewer(req, bridgeSecurity) ? '' : pairedOrigin;
		context.statusEvents.add(res, {
			origin: pairedOrigin,
			jobsOrigin,
			requirePaired: !!jobsOrigin,
			events: ['status', 'capabilities', 'jobs'],
			initialEvents: [
				['status', statusPayload(context, { includePairedOrigins: false, includeDiagnostics: true, jobsOrigin })],
				['capabilities', capabilitiesPayload(context)],
				['jobs', jobManager.snapshot(jobsOrigin)],
			],
		});
		return;
	}

	if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/v1/relay/models')) {
		const pairedOrigin = requirePairing(req, res, bridgeSecurity);
		if (!pairedOrigin) {
			return;
		}
		sendJson(res, 200, modelsPayload(context), pairedOrigin);
		return;
	}

	// Uploaded-media execution is sandbox-only. Native FFmpeg restrictions do
	// not provide OS isolation, and no sandbox backend is connected yet.
	// Reject before either body reader, even if an encoder is injected/configured.
	if (req.method === 'POST' && ['/v1/relay/jobs/encode', '/v1/relay/jobs/encode/cancel'].includes(url.pathname)) {
		// All rejection paths close unread uploads, including authentication failures.
		res.setHeader('Connection', 'close');
		if (rejectQueryToken(req, res, url, 'encode')) return;
		const pairedOrigin = requirePairing(req, res, bridgeSecurity);
		if (!pairedOrigin) return;
		sendErrorJson(req, res, 503, { success: false, category: 'configuration', code: 'sandbox_backend_unavailable', message: 'Encoding is disabled until an isolated sandbox backend is available. Host execution is not permitted.' }, pairedOrigin);
		return;
	}
	if (req.method === 'POST' && url.pathname === '/v1/relay/jobs/upscale') {
		const pairedOrigin = requirePairing(req, res, bridgeSecurity);
		if (!pairedOrigin) return;
		const requestId = String(req.headers['x-alorbach-request-id'] || '').trim();
		const jobToken = String(req.headers['x-alorbach-job-token'] || '').trim();
		const requestHash = String(req.headers['x-alorbach-request-hash'] || '').trim();
		const payload = decodeUpscalePayload(req.headers['x-alorbach-upscale-payload']);
		const mimeType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
		if (!requestId || !jobToken || !requestHash || !payload || !['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)) {
			sendErrorJson(req, res, 400, { success: false, category: 'validation', message: 'Signed local-upscale headers and a PNG, JPEG, or WebP binary body are required.' }, pairedOrigin, { requestId, route: url.pathname });
			return;
		}
		let bytes;
		try { bytes = await readBinaryBody(req, 64 * 1024 * 1024); } catch (error) { sendErrorJson(req, res, error && error.statusCode === 413 ? 413 : 400, { success: false, category: 'validation', message: error.message || 'Binary transfer failed.' }, pairedOrigin, { requestId, route: url.pathname }); try { req.destroy(); } catch (destroyError) {} return; }
		if (!bytes.length) { sendErrorJson(req, res, 400, { success: false, category: 'validation', message: 'The local-upscale source body is empty.' }, pairedOrigin, { requestId, route: url.pathname }); return; }
		const resolved = relayPayloadFor(context, 'upscale', { ...payload, source_bytes: bytes, source_mime_type: mimeType });
		if (resolved.error) { sendErrorJson(req, res, errorStatusForResult(resolved.error), resolved.error, pairedOrigin, { requestId, route: url.pathname }); return; }
		const display = jobDisplayMeta(context, 'upscale', resolved.payload, '', '', resolved.resolved);
		const result = await jobManager.run({ requestId, type: 'upscale', model: modelFromPayload(resolved.payload, ''), origin: pairedOrigin, ...display }, (session) => context.backends.run('upscale', resolved.payload, session));
		context.statusCache.sync();
		if (!result.success) { sendErrorJson(req, res, errorStatusForResult(result), result, pairedOrigin, { requestId, route: url.pathname }); return; }
		const safe = withoutArtifact(result);
		if (!jobManager.artifactByRequestId(requestId) || !safe.response || !safe.response.output) { sendErrorJson(req, res, 500, { success: false, message: 'The local upscale result did not include an artifact manifest.' }, pairedOrigin, { requestId, route: url.pathname }); return; }
		sendJson(res, 200, { ...safe, request_id: requestId, gateway_completion: { job_token: jobToken, request_hash: requestHash, result: safe.response }, artifact_url: `/v1/relay/jobs/${encodeURIComponent(requestId)}/artifact` }, pairedOrigin);
		return;
	}

	if (req.method !== 'POST') {
		sendErrorJson(req, res, 405, { success: false, message: 'Method not allowed.' }, origin);
		return;
	}

	let providerTestOrigin = '';
	if (url.pathname === '/v1/relay/test') {
		if (rejectQueryToken(req, res, url, 'provider test')) return;
		if (isLocalPageOrigin(req, origin)) {
			providerTestOrigin = origin;
		} else if (origin && !isHttpsOrigin(origin) && !isLoopbackHttpOrigin(req, origin)) {
			sendErrorJson(req, res, 403, { success: false, message: 'Remote provider tests require an HTTPS status-page origin.' }, corsOrigin(req, bridgeSecurity));
			return;
		} else {
			providerTestOrigin = requirePairing(req, res, bridgeSecurity);
		}
		if (!providerTestOrigin) return;
	}

	let transcriptionCancelOrigin = '';
	if (url.pathname === '/v1/relay/jobs/transcribe/cancel') {
		res.setHeader('Connection', 'close');
		if (url.search) {
			sendErrorJson(req, res, 400, { success: false, category: 'validation', message: 'Transcription cancellation accepts no query parameters.' }, '', { route: url.pathname });
			return;
		}
		transcriptionCancelOrigin = requirePairing(req, res, bridgeSecurity);
		if (!transcriptionCancelOrigin) return;
	}

	let body;
	try {
		body = await readBody(req, bridgeSecurity.MAX_BODY_BYTES || security.MAX_BODY_BYTES);
	} catch (error) {
		const statusCode = error && error.statusCode === 413 ? 413 : 400;
		sendErrorJson(req, res, statusCode, { success: false, message: error.message || 'Invalid request.' }, corsOrigin(req, bridgeSecurity));
		try { req.destroy(); } catch (destroyError) {}
		return;
	}

	if (STATUS_PAGE_MUTATORS.has(url.pathname) && url.pathname !== '/v1/relay/test' && !requireLocalPageOrigin(req, res, origin)) {
		return;
	}

	if (transcriptionCancelOrigin) {
		if (!requirePairing(req, res, bridgeSecurity)) return;
		const requestId = body?.request_id;
		const ownerHash = transcriptionOwnerHash(headerBridgeToken(req), body);
		if (!ownerHash) {
			sendErrorJson(req, res, 400, { success: false, category: 'validation', message: 'The original job token, request hash, and request id are required.' }, transcriptionCancelOrigin, { route: url.pathname });
			return;
		}
		const status = jobManager.cancelOwnedByRequestId(requestId, { origin: transcriptionCancelOrigin, ownerHash }, 'transcribe', 'local-asr');
		if (!status) {
			sendErrorJson(req, res, 404, { success: false, code: 'local_asr_job_not_found', message: 'No cancellable local transcription matches this request.' }, transcriptionCancelOrigin, { route: url.pathname });
			return;
		}
		if (status === 'running_cancel_unavailable') {
			sendErrorJson(req, res, 409, { success: false, code: 'local_asr_running_cancel_unavailable', message: 'Cancellation after start requires the isolated ASR sandbox.' }, transcriptionCancelOrigin, { requestId, route: url.pathname });
			return;
		}
		context.statusCache.sync();
		sendJson(res, 200, { success: true, request_id: requestId, status }, transcriptionCancelOrigin);
		return;
	}

	if (url.pathname === '/v1/relay/jobs/images/cancel') {
		const requestId = String(body.request_id || '').trim();
		if (!requestId || !jobManager.cancelByRequestId(requestId, 'images', '', 'local-image')) {
			sendErrorJson(req, res, 404, { success: false, category: 'validation', message: 'No active local image generation matches this request.' }, origin, { requestId, route: url.pathname });
			return;
		}
		context.statusCache.sync();
		sendJson(res, 200, { success: true, request_id: requestId, status: 'cancelling' }, origin);
		return;
	}

	if (url.pathname === '/v1/relay/jobs/upscale/cancel') {
		const pairedOrigin = requirePairing(req, res, bridgeSecurity);
		if (!pairedOrigin) return;
		const requestId = String(body.request_id || '').trim();
		if (!requestId || !jobManager.cancelByRequestId(requestId, 'upscale', pairedOrigin)) {
			sendErrorJson(req, res, 404, { success: false, category: 'validation', message: 'No active local CUDA upscale matches this request.' }, pairedOrigin, { requestId, route: url.pathname });
			return;
		}
		context.statusCache.sync();
		sendJson(res, 200, { success: true, request_id: requestId, status: 'cancelling' }, pairedOrigin);
		return;
	}

	if (req.method === 'POST' && url.pathname === '/v1/relay/pairing-code') {
		if (!requireLocalPageOrigin(req, res, origin)) return;
		const disable = body.enabled === false;
		if ((!context.pairingCodePersistenceAvailable && !disable) || typeof context.savePersistentPairingCode !== 'function') {
			sendErrorJson(req, res, 503, { success: false, message: 'OS-backed pairing-code storage is unavailable in this Relay process.' }, origin);
			return;
		}
		const requestedCode = disable ? '' : String(body.pairing_code || '');
		if (!disable && !/^\d{6}$/.test(requestedCode)) {
			sendErrorJson(req, res, 400, { success: false, message: 'Enter exactly six digits, or disable fixed-code mode.' }, origin);
			return;
		}
		try {
			await context.savePersistentPairingCode(requestedCode);
		} catch (error) {
			sendErrorJson(req, res, 503, { success: false, message: error && error.message ? error.message : 'Pairing code could not be saved securely.' }, origin);
			return;
		}
		persistentPairingCode = !!requestedCode;
		pairingCode = requestedCode || security.createPairingCode();
		safeProcessSend({ type: 'pairing-code', pairingCode, persistent: persistentPairingCode }, { logName: 'server' });
		sendJson(res, 200, { success: true, persistent: persistentPairingCode }, origin);
		return;
	}

	if (url.pathname === '/v1/pair') {
		const safeOrigin = bridgeSecurity.normalizeOrigin(body.origin || origin);
		const pairCors = safeOrigin && origin === safeOrigin ? safeOrigin : '';
		if (!safeOrigin) {
			sendErrorJson(req, res, 400, { success: false, message: 'A valid WordPress origin is required.' }, pairCors);
			return;
		}
		if (origin !== safeOrigin) {
			sendErrorJson(req, res, 403, { success: false, message: 'The requesting browser origin must match the site being paired.' });
			return;
		}
		if (body.client === 'status-page' && !isLocalPageOrigin(req, safeOrigin) && !isHttpsOrigin(safeOrigin)) {
			sendErrorJson(req, res, 403, { success: false, message: 'Remote status-page pairing requires HTTPS.' }, pairCors);
			return;
		}
		const limiter = pairingLimiterFor(context, req, origin, safeOrigin);
		if (limiter && !limiter.allow()) {
			const retryAfterMs = limiter.retryAfterMs ? limiter.retryAfterMs() : 0;
			sendErrorJson(req, res, 429, { success: false, category: 'rate_limit', code: 'pairing_rate_limited', message: 'Too many pairing attempts. Wait and retry.', retry_after_ms: retryAfterMs }, pairCors);
			return;
		}
		if (!security.timingSafeEqual(String(body.pairing_code || ''), pairingCode)) {
			if (limiter) limiter.recordFailure();
			sendErrorJson(req, res, 403, { success: false, message: 'Pairing code did not match the local tray app.' }, pairCors);
			return;
		}
		if (limiter) limiter.reset();
		const token = bridgeSecurity.createToken();
		bridgeSecurity.savePairing(safeOrigin, token);
		if (context.statusEvents && typeof context.statusEvents.closeOrigin === 'function') context.statusEvents.closeOrigin(safeOrigin);
		if (!persistentPairingCode) {
			pairingCode = bridgeSecurity.createPairingCode();
			safeProcessSend({ type: 'pairing-code', pairingCode, persistent: false }, { logName: 'server' });
		}
		const extraHeaders = body.client === 'status-page' && isHttpsOrigin(safeOrigin)
			? { 'Set-Cookie': statusPageCookie(token) }
			: {};
		sendJson(res, 200, { success: true, origin: safeOrigin, token }, safeOrigin, extraHeaders);
		return;
	}

	if (url.pathname === '/v1/unpair') {
		const pairedOrigin = requirePairing(req, res, bridgeSecurity);
		if (!pairedOrigin) {
			return;
		}
		bridgeSecurity.removePairing(pairedOrigin);
		if (context.statusEvents && typeof context.statusEvents.closeOrigin === 'function') context.statusEvents.closeOrigin(pairedOrigin);
		sendJson(res, 200, { success: true }, pairedOrigin, { 'Set-Cookie': clearStatusPageCookie() });
		return;
	}

	if (url.pathname === '/v1/asr/settings') {
		if (!context.codex.saveAsrSettings || !context.codex.asrSettings) {
			sendErrorJson(req, res, 500, { success: false, message: 'ASR settings are unavailable.' }, origin);
			return;
		}
		const settings = context.codex.saveAsrSettings(body.settings || body || {});
		const payload = context.codex.asrSettings();
		context.statusEvents.broadcast('status', statusPayload(context, { includePairedOrigins: true }));
		context.statusEvents.broadcast('capabilities', capabilitiesPayload(context));
		sendJson(res, 200, { success: true, settings, capabilities: payload.capabilities }, origin);
		return;
	}
	if (url.pathname === '/v1/asr/setup') {
		if (!context.codex.setupAsr) {
			sendErrorJson(req, res, 500, { success: false, message: 'Local ASR setup is unavailable.' }, origin);
			return;
		}
		const result = await withSetupLock('asr', () => context.codex.setupAsr({ model_id: body.model_id || body.model || '', runtime: body.runtime || '' }));
		if (result.success && context.codex.asrStatus) {
			context.codex.asrStatus({ refresh: true });
		}
		context.statusCache.sync();
		context.statusEvents.broadcast('status', statusPayload(context, { includePairedOrigins: true }));
		context.statusEvents.broadcast('capabilities', capabilitiesPayload(context));
		if (!result.success) {
			sendErrorJson(req, res, errorStatusForResult(result), result, origin, { route: url.pathname });
			return;
		}
		sendJson(res, 200, result, origin);
		return;
	}
	if (url.pathname === '/v1/music-analysis/settings') {
		if (!context.musicAnalysis.saveSettings || !context.musicAnalysis.publicSettings) {
			sendErrorJson(req, res, 500, { success: false, message: 'Music analysis settings are unavailable.' }, origin);
			return;
		}
		const settings = context.musicAnalysis.saveSettings(body.settings || body || {});
		const payload = context.musicAnalysis.publicSettings();
		context.statusEvents.broadcast('status', statusPayload(context, { includePairedOrigins: true }));
		context.statusEvents.broadcast('capabilities', capabilitiesPayload(context));
		sendJson(res, 200, { success: true, settings, capabilities: payload.capabilities }, origin);
		return;
	}
	if (url.pathname === '/v1/music-analysis/setup') {
		if (!context.musicAnalysis.setup) {
			sendErrorJson(req, res, 500, { success: false, message: 'Music analysis setup is unavailable.' }, origin);
			return;
		}
		const result = await withSetupLock('music-analysis', () => context.musicAnalysis.setup());
		context.statusCache.sync();
		context.statusEvents.broadcast('status', statusPayload(context, { includePairedOrigins: true }));
		context.statusEvents.broadcast('capabilities', capabilitiesPayload(context));
		if (!result.success) {
			sendErrorJson(req, res, errorStatusForResult(result), result, origin, { route: url.pathname });
			return;
		}
		sendJson(res, 200, result, origin);
		return;
	}
	if (url.pathname === '/v1/upscale/settings') {
		if (!context.localUpscale.saveSettings || !context.localUpscale.publicSettings) {
			sendErrorJson(req, res, 500, { success: false, message: 'Local upscale settings are unavailable.' }, origin);
			return;
		}
		const settings = context.localUpscale.saveSettings(body.settings || body || {});
		const driver = context.backends && context.backends.getDriverById ? context.backends.getDriverById('local-upscale') : null;
		if (driver && driver.refresh) await driver.refresh();
		const payload = context.localUpscale.publicSettings();
		context.statusCache.sync();
		context.statusEvents.broadcast('status', statusPayload(context, { includePairedOrigins: true }));
		context.statusEvents.broadcast('capabilities', capabilitiesPayload(context));
		sendJson(res, 200, { success: true, settings, models: payload.models, capabilities: payload }, origin);
		return;
	}
	if (url.pathname === '/v1/upscale/setup') {
		if (!context.localUpscale.setup) {
			sendErrorJson(req, res, 500, { success: false, message: 'Local upscale setup is unavailable.' }, origin);
			return;
		}
		const result = await withSetupLock('upscale', () => context.localUpscale.setup({ model: body.model || '', engine: body.engine || 'swinir', accept_restricted: body.accept_restricted === true }));
		const driver = context.backends && context.backends.getDriverById ? context.backends.getDriverById('local-upscale') : null;
		if (driver && driver.refresh) await driver.refresh();
		context.statusCache.sync();
		context.statusEvents.broadcast('status', statusPayload(context, { includePairedOrigins: true }));
		context.statusEvents.broadcast('capabilities', capabilitiesPayload(context));
		if (!result.success) {
			sendErrorJson(req, res, errorStatusForResult(result), result, origin, { route: url.pathname });
			return;
		}
		sendJson(res, 200, result, origin);
		return;
	}
	if (url.pathname === '/v1/image/settings') {
		if (!context.localImage || !context.localImage.saveSettings || !context.localImage.publicSettings) {
			sendErrorJson(req, res, 500, { success: false, message: 'Local image settings are unavailable.' }, origin);
			return;
		}
		const settings = context.localImage.saveSettings(body.settings || body || {});
		const driver = context.backends && context.backends.getDriverById ? context.backends.getDriverById('local-image') : null;
		if (driver && driver.refresh) await driver.refresh();
		const payload = context.localImage.publicSettings();
		context.statusCache.sync();
		context.statusEvents.broadcast('status', statusPayload(context, { includePairedOrigins: true }));
		context.statusEvents.broadcast('capabilities', capabilitiesPayload(context));
		sendJson(res, 200, { success: true, settings, models: payload.models, capabilities: payload }, origin);
		return;
	}
	if (url.pathname === '/v1/image/setup') {
		if (!context.localImage || !context.localImage.setup) {
			sendErrorJson(req, res, 500, { success: false, message: 'Local image setup is unavailable.' }, origin);
			return;
		}
		const result = await withSetupLock('image', () => context.localImage.setup({ model: body.model || '', download_model: body.download_model === true }));
		const driver = context.backends && context.backends.getDriverById ? context.backends.getDriverById('local-image') : null;
		if (driver && driver.refresh) await driver.refresh({ forceProbe: true });
		context.statusCache.sync();
		context.statusEvents.broadcast('status', statusPayload(context, { includePairedOrigins: true }));
		context.statusEvents.broadcast('capabilities', capabilitiesPayload(context));
		if (!result.success) {
			sendErrorJson(req, res, errorStatusForResult(result), result, origin, { route: url.pathname });
			return;
		}
		sendJson(res, 200, result, origin);
		return;
	}
	if (url.pathname === '/v1/relay/settings') {
		const previous = context.relaySettings.settings();
		try {
			if (context.relaySettings.validateSettings) context.relaySettings.validateSettings(body.settings || body || {});
			context.relaySettings.saveSettings(body.settings || body || {});
		} catch (error) {
			if (error && error.code === 'invalid_settings') {
				sendErrorJson(req, res, 400, { success: false, category: 'validation', code: 'invalid_settings', message: error.message }, origin, { route: url.pathname });
				return;
			}
			throw error;
		}
		const settings = context.relaySettings.publicSettings
			? context.relaySettings.publicSettings()
			: context.relaySettings.settings();
		const cliPathsChanged = JSON.stringify(previous && previous.cli_paths || {}) !== JSON.stringify(settings && settings.cli_paths || {});
		context.rebuildBackends('settings');
		context.statusCache.sync();
		if (cliPathsChanged) context.statusCache.refresh();
		context.statusEvents.broadcast('status', statusPayload(context, { includePairedOrigins: true }));
		context.statusEvents.broadcast('capabilities', capabilitiesPayload(context));
		sendJson(res, 200, { success: true, settings, listen_port: context.listenPort || Number(process.env.ALORBACH_CODEX_BRIDGE_PORT || 8765), models: context.backends.models(), backends: context.backends.capabilities(), refresh_started: cliPathsChanged, refresh: context.statusCache.status().refresh || null }, origin);
		return;
	}
	if (url.pathname === '/v1/relay/refresh') {
		context.rebuildBackends();
		context.statusCache.refresh();
		const current = context.statusCache.status();
		sendJson(res, 202, { success: true, checking: true, refresh: current.refresh || null }, origin);
		return;
	}
	if (url.pathname === '/v1/relay/test') {
		const testOrigin = providerTestOrigin;
		const jobType = String(body.job_type || '').trim();
		const model = String(body.model || '').trim();
		if (!['chat', 'images', 'videos', 'transcribe', 'media.analyze', 'music.analyze'].includes(jobType)) {
			sendErrorJson(req, res, 400, { success: false, category: 'validation', message: 'Provider tests support chat, images, videos, media analysis, transcription, or music analysis.' }, origin);
			return;
		}
		if (!model) {
			sendErrorJson(req, res, 400, { success: false, category: 'validation', message: 'Choose a specific provider model to run a provider test.' }, origin);
			return;
		}
		const chatTest = jobType === 'chat' ? chatTestPayloadFrom(body) : null;
		if (chatTest && chatTest.error) {
			sendErrorJson(req, res, 400, chatTest.error, origin);
			return;
		}
		if (chatTest && !(context.backends.models() || []).some((entry) => entry && (entry.id === model || entry.legacy_id === model))) {
			sendErrorJson(req, res, 400, { success: false, category: 'configuration', code: 'backend_model_unknown', message: `Selected chat model is not available: ${model}.` }, origin);
			return;
		}
		const suppliedRequestId = validLocalTestRequestId(body.test_request_id);
		if (body.test_request_id !== undefined && suppliedRequestId === null) {
			sendErrorJson(req, res, 400, { success: false, category: 'validation', message: 'Provider test request IDs must start with status-test- and contain only letters, numbers, and hyphens.' }, origin);
			return;
		}
		const requestedPayload = chatTest ? { model } : {
			...(body.payload && typeof body.payload === 'object' ? body.payload : {}),
			model,
			prompt: String(body.prompt || '').trim(),
		};
		if (chatTest) {
			requestedPayload.messages = chatTest.messages;
			requestedPayload.max_tokens = chatTest.max_tokens;
			if (chatTest.effort) requestedPayload.effort = chatTest.effort;
		}
		if (body.input_reference_data_url && !chatTest) {
			requestedPayload.input_reference_data_url = String(body.input_reference_data_url);
		}
		for (const key of chatTest ? [] : ['audio_base64', 'audio_format', 'language', 'locale', 'xai_options', 'media_data_url', 'media_url', 'frames', 'size', 'quality', 'background', 'image_size', 'seconds', 'aspect_ratio', 'resolution', 'n', 'candidate_count', 'provider_options', 'output_format', 'cloud_upload_confirmed', 'cloud_consent', 'generate_audio']) {
			if (body[key] !== undefined) requestedPayload[key] = body[key];
		}
		const resolveTest = () => {
			if (jobType === 'images') {
				const imageModel = (context.backends.models() || []).find((entry) => entry && (entry.id === model || entry.legacy_id === model));
				if (imageModel && imageModel.image_capabilities && imageModel.image_capabilities.cloud_upload) requestedPayload.cloud_upload_confirmed = true;
			}
			return relayPayloadFor(context, jobType, requestedPayload);
		};
		// A full provider refresh can take many seconds (CLI probes), so it must not delay job creation when the chosen
		// backend is already ready. Refresh and retry once only if the backend looks unavailable from the cached status.
		let resolved = resolveTest();
		if (resolved.error && (resolved.error.code === 'backend_unavailable' || resolved.error.code === 'backend_unknown')) {
			await context.statusCache.refresh();
			resolved = resolveTest();
		}
		if (resolved.error) {
			sendErrorJson(req, res, errorStatusForResult(resolved.error), resolved.error, origin, { route: url.pathname });
			return;
		}
		if (chatTest && chatTest.image_type === 'gif' && !(resolved.resolved && resolved.resolved.driver && resolved.resolved.driver.kind === 'api')) {
			sendErrorJson(req, res, 400, chatTestValidationError('This provider accepts PNG, JPEG, or WebP test images.'), origin);
			return;
		}
		const display = jobDisplayMeta(context, jobType, resolved.payload, '', '', resolved.resolved);
		const requestId = suppliedRequestId || `status-test-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
		const result = await jobManager.run({
			requestId,
			type: jobType,
			model: modelFromPayload(resolved.payload, model),
			origin: testOrigin,
			...display,
		}, (session) => context.backends.run(jobType, resolved.payload, session));
		context.statusCache.sync();
		if (!result.success) {
			sendErrorJson(req, res, errorStatusForResult(result), result, origin, { requestId, route: url.pathname });
			return;
		}
		sendJson(res, 200, { ...result, request_id: requestId }, origin);
		return;
	}

	const pairedOrigin = requirePairing(req, res, bridgeSecurity);
	if (!pairedOrigin) {
		return;
	}
	if (!body.job_token || !body.request_hash || !body.request_id) {
		sendErrorJson(req, res, 400, { success: false, message: 'Signed WordPress job token, request hash, and request id are required.' }, pairedOrigin, { requestId: body.request_id });
		return;
	}
	if (url.pathname === '/v1/chat' || url.pathname === '/v1/relay/jobs/chat') {
		const isRelayRoute = url.pathname === '/v1/relay/jobs/chat';
		const resolved = isRelayRoute ? relayPayloadFor(context, 'chat', body.payload || {}) : { payload: body.payload || {} };
		if (resolved.error) { sendErrorJson(req, res, 503, resolved.error, pairedOrigin, { requestId: body.request_id, route: url.pathname }); return; }
		const display = isRelayRoute ? jobDisplayMeta(context, 'chat', resolved.payload, '', '', resolved.resolved) : { provider: 'codex-cli', providerLabel: 'Codex CLI', workflow: workflowForJob('chat', 'codex-cli') };
		const result = await jobManager.run({
			requestId: body.request_id,
			type: 'chat',
			model: modelFromPayload(resolved.payload, 'codex-local:auto'),
			origin: pairedOrigin,
			...display,
		}, (session) => isRelayRoute ? context.backends.run('chat', resolved.payload, session) : codexAdapter.chat(resolved.payload, session));
		if (!result.success) {
			sendErrorJson(req, res, errorStatusForResult(result), result, pairedOrigin, { requestId: body.request_id, route: url.pathname });
			return;
		}
		sendJson(res, 200, result, pairedOrigin);
		return;
	}
	if (url.pathname === '/v1/images' || url.pathname === '/v1/relay/jobs/images') {
		const isRelayRoute = url.pathname === '/v1/relay/jobs/images';
		const resolved = isRelayRoute ? relayPayloadFor(context, 'images', body.payload || {}) : { payload: body.payload || {} };
		if (resolved.error) { sendErrorJson(req, res, errorStatusForResult(resolved.error), resolved.error, pairedOrigin, { requestId: body.request_id, route: url.pathname }); return; }
		const display = isRelayRoute ? jobDisplayMeta(context, 'images', resolved.payload, '', '', resolved.resolved) : { provider: 'codex-cli', providerLabel: 'Codex CLI', workflow: workflowForJob('images', 'codex-cli') };
		const result = await jobManager.run({
			requestId: body.request_id,
			type: 'images',
			model: modelFromPayload(resolved.payload, 'codex-local:image'),
			origin: pairedOrigin,
			...display,
		}, (session) => isRelayRoute ? context.backends.run('images', resolved.payload, session) : codexAdapter.images(resolved.payload, session));
		if (!result.success) {
			sendErrorJson(req, res, errorStatusForResult(result), result, pairedOrigin, { requestId: body.request_id, route: url.pathname });
			return;
		}
		sendJson(res, 200, result, pairedOrigin);
		return;
	}
	if (url.pathname === '/v1/transcribe' || url.pathname === '/v1/relay/jobs/transcribe') {
		const isRelayRoute = url.pathname === '/v1/relay/jobs/transcribe';
		const resolved = isRelayRoute ? relayPayloadFor(context, 'transcribe', body.payload || {}) : { payload: body.payload || {} };
		if (resolved.error) { sendErrorJson(req, res, 503, resolved.error, pairedOrigin, { requestId: body.request_id, route: url.pathname }); return; }
		const display = isRelayRoute ? jobDisplayMeta(context, 'transcribe', resolved.payload, '', '', resolved.resolved) : { provider: 'local-asr', providerLabel: 'Local ASR', workflow: workflowForJob('transcribe', 'local-asr') };
		const ownedLocal = isRelayRoute && display.provider === 'local-asr';
		const ownerHash = ownedLocal ? transcriptionOwnerHash(bridgeToken(req), body) : '';
		if (ownedLocal && !ownerHash) {
			sendErrorJson(req, res, 400, { success: false, category: 'validation', message: 'The signed job token, request hash, and request id must be nonempty strings.' }, pairedOrigin, { route: url.pathname });
			return;
		}
		const result = await jobManager.run({
			requestId: body.request_id,
			type: 'transcribe',
			model: modelFromPayload(resolved.payload, 'local-asr'),
			origin: pairedOrigin,
			...(ownedLocal ? {
				ownerHash,
				allowOwnerRunningCancel: resolved.resolved?.capabilities?.sandbox === true,
			} : {}),
			...display,
		}, (session) => isRelayRoute ? context.backends.run('transcribe', resolved.payload, session) : codexAdapter.transcribe(resolved.payload, session));
		if (!result.success) {
			sendErrorJson(req, res, errorStatusForResult(result), result, pairedOrigin, { requestId: body.request_id, route: url.pathname });
			return;
		}
		sendJson(res, 200, result, pairedOrigin);
		return;
	}
	if (url.pathname === '/v1/videos') {
		// OpenAI shut down Sora 2 and the Videos API on 24 Sep 2026; video jobs go through /v1/relay/jobs/videos.
		sendErrorJson(req, res, 410, { success: false, category: 'configuration', code: 'openai_videos_removed', message: 'The legacy /v1/videos route ran the OpenAI Videos API, which OpenAI shut down. Use /v1/relay/jobs/videos with a Relay video model such as model-relay:xai:imagine-video.' }, pairedOrigin, { requestId: body.request_id, route: url.pathname });
		return;
	}
	if (url.pathname === '/v1/relay/jobs/videos') {
		const resolved = relayPayloadFor(context, 'videos', body.payload || {});
		if (resolved.error) { sendErrorJson(req, res, 503, resolved.error, pairedOrigin, { requestId: body.request_id, route: url.pathname }); return; }
		const display = jobDisplayMeta(context, 'videos', resolved.payload, '', '', resolved.resolved);
		const result = await jobManager.run({
			requestId: body.request_id,
			type: 'videos',
			model: modelFromPayload(resolved.payload, 'model-relay:xai:imagine-video'),
			origin: pairedOrigin,
			...display,
		}, (session) => context.backends.run('videos', resolved.payload, session));
		if (!result.success) {
			sendErrorJson(req, res, errorStatusForResult(result), result, pairedOrigin, { requestId: body.request_id, route: url.pathname });
			return;
		}
		sendJson(res, 200, result, pairedOrigin);
		return;
	}
	if (url.pathname === '/v1/media/analyze' || url.pathname === '/v1/relay/jobs/media/analyze') {
		const isRelayRoute = url.pathname === '/v1/relay/jobs/media/analyze';
		const resolved = isRelayRoute ? relayPayloadFor(context, 'media.analyze', body.payload || {}) : { payload: body.payload || {} };
		if (resolved.error) { sendErrorJson(req, res, 503, resolved.error, pairedOrigin, { requestId: body.request_id, route: url.pathname }); return; }
		const display = isRelayRoute ? jobDisplayMeta(context, 'media.analyze', resolved.payload, '', '', resolved.resolved) : { provider: 'codex-cli', providerLabel: 'Codex CLI', workflow: workflowForJob('media.analyze', 'codex-cli') };
		const result = await jobManager.run({
			requestId: body.request_id,
			type: 'media_analysis',
			model: modelFromPayload(resolved.payload, 'codex-local:auto'),
			origin: pairedOrigin,
			...display,
		}, (session) => isRelayRoute ? context.backends.run('media.analyze', resolved.payload, session) : context.mediaAnalysis.analyze(resolved.payload, codexAdapter, session));
		if (!result.success) {
			sendErrorJson(req, res, errorStatusForResult(result), result, pairedOrigin, { requestId: body.request_id, route: url.pathname });
			return;
		}
		sendJson(res, 200, result, pairedOrigin);
		return;
	}
	if (url.pathname === '/v1/music/analyze' || url.pathname === '/v1/relay/jobs/music/analyze') {
		const isRelayRoute = url.pathname === '/v1/relay/jobs/music/analyze';
		const resolved = isRelayRoute ? relayPayloadFor(context, 'music.analyze', body.payload || {}) : { payload: body.payload || {} };
		if (resolved.error) { sendErrorJson(req, res, 503, resolved.error, pairedOrigin, { requestId: body.request_id, route: url.pathname }); return; }
		const display = isRelayRoute ? jobDisplayMeta(context, 'music.analyze', resolved.payload, '', '', resolved.resolved) : { provider: 'music-analysis', providerLabel: 'Local Music Analysis', workflow: workflowForJob('music.analyze', 'music-analysis') };
		const result = await jobManager.run({
			requestId: body.request_id,
			type: 'music_analysis',
			model: modelFromPayload(resolved.payload, 'model-relay:music-analysis:core'),
			origin: pairedOrigin,
			...display,
		}, (session) => isRelayRoute ? context.backends.run('music.analyze', resolved.payload, session) : context.musicAnalysis.analyze(resolved.payload, session));
		if (!result.success) {
			sendErrorJson(req, res, errorStatusForResult(result), result, pairedOrigin, { requestId: body.request_id, route: url.pathname });
			return;
		}
		sendJson(res, 200, result, pairedOrigin);
		return;
	}
	sendErrorJson(req, res, 404, { success: false, message: 'Unknown local bridge route.' }, pairedOrigin, { requestId: body.request_id });
}

function configuredRelayCliPaths(context) {
	const settings = context.relaySettings && context.relaySettings.settings ? context.relaySettings.settings() : {};
	const saved = settings && settings.cli_paths && typeof settings.cli_paths === 'object' ? settings.cli_paths : {};
	return Object.fromEntries(Object.entries(saved).map(([key, value]) => [key, expandWindowsEnvironmentVariables(value)]));
}

function applyRelayCliPaths(context) {
	const cliPaths = configuredRelayCliPaths(context);
	if (context.codex && typeof context.codex.setCodexBinary === 'function') {
		context.codex.setCodexBinary(cliPaths['codex-cli'] || '');
	}
	return cliPaths;
}

function createServer(options = {}) {
	const statusEvents = createStatusEvents({ jobsFor: (origin) => context.jobManager.snapshot(origin), isPaired: (origin) => !!context.security.getPairing(origin) });
	const onJobState = (snapshot) => {
		if (typeof options.onJobState === 'function') {
			options.onJobState(snapshot);
		} else {
			sendJobStateSnapshot(snapshot);
		}
		statusEvents.broadcast('jobs', snapshot);
	};
	const context = {
		codex: options.codex || codex,
		mediaAnalysis: options.mediaAnalysis || mediaAnalysis,
		musicAnalysis: options.musicAnalysis || musicAnalysis,
		localUpscale: options.localUpscale || localUpscale,
		localImage: options.localImage || localImage,
		security: options.security || security,
		jobManager: options.jobManager || createJobManager({ ...options, onJobState }),
		statusEvents,
		relaySettings: options.relaySettings || relaySettings,
		pairingLimiters: new Map(),
		persistPairingFailures: options.persistPairingFailures === true,
		pairingCodePersistenceAvailable: options.pairingCodePersistenceAvailable === true || pairingCodePersistenceAvailable,
		savePersistentPairingCode: options.savePersistentPairingCode || requestPersistentPairingCodeSave,
		listenPort: Number(options.port || process.env.ALORBACH_CODEX_BRIDGE_PORT || 8765),
	};
	context.anthropicUsage = options.anthropicUsage || createAnthropicUsage({
		fetch: options.fetch,
		getConfig: () => {
			const resolved = context.relaySettings && typeof context.relaySettings.resolved === 'function' ? context.relaySettings.resolved() : null;
			return resolved && resolved.providers && resolved.providers.anthropic || {};
		},
	});
	context.usesProvidedBackends = !!options.backends;
	context.rebuildBackends = (reason) => {
		const cliPaths = applyRelayCliPaths(context);
		const driverOpts = context.relaySettings && typeof context.relaySettings.driverOptions === 'function'
			? context.relaySettings.driverOptions()
			: {};
		if ((reason === 'settings' || options.maxConcurrent == null) && context.jobManager && typeof context.jobManager.setMaxConcurrent === 'function' && context.relaySettings && typeof context.relaySettings.resolved === 'function') {
			context.jobManager.setMaxConcurrent(context.relaySettings.resolved().runtime.max_concurrent_jobs);
		}
		if (context.usesProvidedBackends) return context.backends;
		context.backends = createBackendRegistry({
			codex: context.codex,
			mediaAnalysis: context.mediaAnalysis,
			musicAnalysis: context.musicAnalysis,
			upscale: options.upscale || {},
			image: options.image || {},
			grok: { ...(driverOpts.grok || {}), ...(options.grok || {}) },
			cursor: { ...(driverOpts.cursor || {}), ...(options.cursor || {}) },
			antigravity: { ...(driverOpts.antigravity || {}), ...(options.antigravity || {}) },
			xai: { ...(driverOpts.xai || {}), ...(options.xai || {}) },
			openai: { ...(driverOpts.openai || {}), ...(options.openai || {}) },
			anthropic: { ...(driverOpts.anthropic || {}), ...(options.anthropic || {}) },
			cli: { ...(driverOpts.cli || {}), ...(options.cli || {}) },
			apiKeyChat: { ...(driverOpts.apiKeyChat || {}), ...(options.apiKeyChat || {}) },
			fetchTimeoutMs: driverOpts.fetchTimeoutMs,
			cliPaths,
		});
		if (context.statusCache && typeof context.statusCache.refresh === 'function') {
			context.statusCache.refresh();
		}
		return context.backends;
	};
	context.backends = options.backends || null;
	context.rebuildBackends();
	context.statusCache = options.statusCache || createStatusCache(context, (status, capabilities) => { context.statusEvents.broadcast('status', statusPayload(context, { includePairedOrigins: true })); context.statusEvents.broadcast('capabilities', capabilitiesPayload(context)); });
	context.renderCapabilities = options.renderCapabilities || createRenderCapabilities({ ...(options.renderTools || {}), ffmpegPath: options.encode && options.encode.executable || options.renderTools && options.renderTools.ffmpegPath, cachedCapabilities: () => context.statusCache.capabilities ? context.statusCache.capabilities() : {} });
	const getRenderStorageSettings = () => relaySettings.normalizeBlender(context.relaySettings.settings().blender).storage;
	const renderStorageBudget = new RenderStorageBudget({ getMaxTotalBytes: () => getRenderStorageSettings().max_total_bytes });
	context.renderUploads = createRenderUploadRoutes({ config: options.renderUploads, security: context.security, requirePairing, storageBudget: renderStorageBudget, getStorageSettings: getRenderStorageSettings });
	context.renderUrlImports = createRenderUrlImportRoutes({ config: options.renderUploads, security: context.security, requirePairing, uploads: context.renderUploads.fileImports, download: options.renderUrlDownload });
	context.blenderRoutes = createBlenderRoutes({ config: options.blenderSandbox, jobManager: context.jobManager, security: context.security, requirePairing, uploads: context.renderUploads.blenderUploads, storageBudget: renderStorageBudget, getBlenderSettings: () => context.relaySettings.settings().blender });
	const glVideoConfig = options.glVideoSandbox || {};
	context.glVideoRoutes = createGlVideoRoutes({
		config: glVideoConfig, sandbox: createGlVideoSandbox(glVideoConfig), jobManager: context.jobManager,
		security: context.security, requirePairing, uploads: context.renderUploads.blenderUploads, storageBudget: renderStorageBudget,
	});
	const remotionConfig = options.remotionSandbox || {};
	const operatorRemotionMesa25 = options.operatorRemotionGpuProbe === 'd3d12-mesa25';
	const operatorRemotionD3D12 = options.operatorRemotionGpuProbe === 'd3d12' || options.operatorRemotionGpuProbe === 'd3d12-surfaceless' || operatorRemotionMesa25;
	const operatorRemotionD3D12Image = operatorRemotionMesa25 ? MESA25_DRIVER_IMAGE : DRIVER_IMAGE;
	const operatorRemotionNvidia = options.operatorRemotionGpuProbe === true;
	const nvidiaImageApproved = remotionConfig.imageId === APPROVED_REMOTION_PROBE_IMAGE_ID;
	const remotionRenderer = createRemotionSandbox({ ...remotionConfig, enabled: remotionConfig.developmentEnabled === true || (operatorRemotionNvidia && nvidiaImageApproved) });
	context.remotionRoutes = createRemotionRoutes({ config: remotionConfig, sandbox: remotionRenderer, jobManager: context.jobManager, security: context.security, requirePairing });
	async function runD3D12InServerQueue(imageId, session) {
		if (!server.listening || server.address()?.address !== '127.0.0.1') {
			return { success: false, code: 'remotion_operator_configuration_required', termination_confirmed: true };
		}
		serverD3D12Sessions.add(session);
		try {
			return await runQueuedD3D12Probe(imageId, session, { ...options.remotionD3D12ProbeDependencies,
				mesaSurfaceless: options.operatorRemotionGpuProbe === 'd3d12-surfaceless', mesa25: operatorRemotionMesa25 });
		} finally {
			serverD3D12Sessions.delete(session);
		}
	}
	const operatorRemotionProbe = createStartupRemotionProbe({
		jobManager: context.jobManager,
		enabled: operatorRemotionNvidia || operatorRemotionD3D12,
		d3d12: operatorRemotionD3D12,
		imageId: operatorRemotionD3D12 ? operatorRemotionD3D12Image : remotionConfig.imageId,
		approvedImageId: operatorRemotionD3D12 ? operatorRemotionD3D12Image : APPROVED_REMOTION_PROBE_IMAGE_ID,
		runProbe: operatorRemotionD3D12 ? runD3D12InServerQueue : (imageId, session) => remotionRenderer.probeGpuForOperator(imageId, session),
		deadlineMs: operatorRemotionD3D12 ? 360000 : undefined,
		report: evidence => appendLog('server', 'Operator Remotion hardware probe.', evidence),
	});
	context.encodeRoutes = createEncodeRoutes({ config: options.encodeSandbox, jobManager: context.jobManager, security: context.security, requirePairing, uploads: context.renderUploads.blenderUploads, storageBudget: renderStorageBudget, getStorageSettings: getRenderStorageSettings });
	context.asrRoutes = createAsrRoutes({ config: options.asrSandbox, jobManager: context.jobManager, security: context.security, requirePairing, uploads: context.renderUploads.blenderUploads, storageBudget: renderStorageBudget, getStorageSettings: getRenderStorageSettings });
	context.upscaleRoutes = createUpscaleRoutes({ config: options.upscaleSandbox, jobManager: context.jobManager, security: context.security, requirePairing, uploads: context.renderUploads.blenderUploads, storageBudget: renderStorageBudget, getStorageSettings: getRenderStorageSettings });
	context.imageUpscaleRoutes = createUpscaleImageRoutes({ config: options.imageUpscaleSandbox, jobManager: context.jobManager, security: context.security, requirePairing, getDefaultModel: () => context.relaySettings.settings().defaults.upscale });
	context.operatorImageUpscaleRoutes = createOperatorImageUpscaleRoutes({ config: options.operatorImageUpscaleE2e, jobManager: context.jobManager, security: context.security, requirePairing });
	// Local synthetic probes share the Relay GPU lane and run a read-only
	// Docker and NVIDIA preflight before each worker launch.
	const reportAsr = evidence => appendLog('server', 'Operator ASR hardware probe.', evidence);
	const reportImage = evidence => appendLog('server', 'Operator image upscale hardware probe.', evidence);
	const operatorAsrProbe = createStartupAsrProbe({
		jobManager: context.jobManager,
		modelId: options.operatorAsrGpuProbe,
		dockerExecutable: options.asrSandbox?.dockerExecutable,
		report: reportAsr,
	});
	const operatorImageUpscaleProbe = createStartupImageUpscaleProbe({
		jobManager: context.jobManager,
		enabled: options.operatorImageUpscaleGpuProbe === true,
		dockerExecutable: options.imageUpscaleSandbox?.dockerExecutable,
		report: reportImage,
	});
	const mediaBatchRequested = options.operatorMediaGpuProbes === true;
	const operatorMediaProbeBatch = createStartupMediaProbeBatch({
		jobManager: context.jobManager,
		enabled: mediaBatchRequested,
		conflictingRequest: operatorRemotionD3D12 || operatorRemotionNvidia ||
			!!options.operatorAsrGpuProbe || options.operatorImageUpscaleGpuProbe === true,
		isListening: () => !stopping && server.listening,
		asrDocker: options.asrSandbox?.dockerExecutable,
		imageDocker: options.imageUpscaleSandbox?.dockerExecutable,
		reportAsr, reportImage,
		report: evidence => appendLog('server', 'Operator media hardware probe batch.', evidence),
	});
	renderStorageBudget.initializeWith(() => Promise.all([context.renderUploads.initializeStorage(), context.blenderRoutes.initializeStorage(), context.glVideoRoutes.initializeStorage(), context.encodeRoutes.initializeStorage(), context.asrRoutes.initializeStorage(), context.upscaleRoutes.initializeStorage()]));
	let initialRefreshTimer;
	if (options.backgroundRefresh !== false) {
		initialRefreshTimer = setTimeout(() => context.statusCache.refresh(), 1000);
		if (typeof initialRefreshTimer.unref === 'function') initialRefreshTimer.unref();
	}
	let stopping = false;
	const server = http.createServer((req, res) => {
		if (stopping) {
			res.writeHead(503, { Connection: 'close' });
			res.end();
			return;
		}
		route(req, res, context).catch((error) => {
			appendLog('server', 'Unhandled route failure.', {
				error: safeError(error),
				url: publicRoute(req.url),
				method: req.method,
			});
			try {
				if (!res.headersSent && !res.destroyed && !res.writableEnded) {
					sendErrorJson(req, res, 500, { success: false, message: error && error.message ? error.message : 'Unexpected bridge failure.' }, exposeOrigin(req, context.security));
				}
			} catch (sendError) {
				appendLog('server', 'Failed to send route error response.', { error: safeError(sendError) });
			}
		});
	});
	server.jobManager = context.jobManager;
	// Local operator-only state for in-process diagnostics and tests.
	server.glVideoRoutes = context.glVideoRoutes;
	server.remotionRoutes = context.remotionRoutes;
	server.operatorRemotionProbeStatus = operatorRemotionProbe.status;
	server.operatorAsrProbeStatus = operatorAsrProbe.status;
	server.operatorImageUpscaleProbeStatus = operatorImageUpscaleProbe.status;
	server.operatorMediaProbeBatchStatus = operatorMediaProbeBatch.status;
	let cleanupPromise;
	function closeRenderServices() {
		if (!cleanupPromise) {
			// Invoke every closer, including when another throws synchronously, and
			// retain one result across explicit and HTTP-event shutdown paths. Keep
			// storage locked if any worker cannot establish its termination.
			const closers = [context.blenderRoutes, context.glVideoRoutes, context.remotionRoutes, operatorRemotionProbe, context.encodeRoutes, context.asrRoutes, operatorAsrProbe, context.upscaleRoutes, context.imageUpscaleRoutes, context.operatorImageUpscaleRoutes, operatorImageUpscaleProbe, operatorMediaProbeBatch, context.renderUrlImports];
			const workers = closers.map(service => Promise.resolve().then(() => service.close()));
			workers.push(context.jobManager.stopGpuWork());
			cleanupPromise = Promise.allSettled(workers).then(results => {
				const failure = results.find(result => result.status === 'rejected');
				if (failure) throw failure.reason;
				return context.renderUploads.close();
			});
			// A bare Node close has no promise consumer. Record failure without
			// converting the retained cleanupPromise into successful completion.
			cleanupPromise.catch(error => appendLog('server', 'Render service cleanup is unconfirmed; await server.waitForCleanup() before reporting shutdown readiness.', { error: safeError(error) }));
		}
		return cleanupPromise;
	}
	// Node's close callback/event confirms only HTTP listener/connections, not
	// asynchronous worker cleanup. This additive API starts/joins all render
	// service cleanup; it does not close the listener. It rejects on uncertainty.
	server.waitForCleanup = closeRenderServices;
	server.closeRenderUploads = closeRenderServices;
	let shutdownPromise;
	server.prepareShutdown = () => {
		if (!shutdownPromise) {
			stopping = true;
			clearTimeout(initialRefreshTimer);
			if (server.listening) server.close();
			server.closeAllConnections();
			shutdownPromise = closeRenderServices();
		}
		return shutdownPromise;
	};
	server.on('close', () => { stopping = true; clearTimeout(initialRefreshTimer); closeRenderServices(); });
	server.on('listening', () => {
		const address = server.address();
		if (address && address.port) context.listenPort = address.port;
	});
	if (mediaBatchRequested) {
		server.once('listening', operatorMediaProbeBatch.start);
	} else {
		server.once('listening', operatorRemotionProbe.start);
		server.once('listening', operatorAsrProbe.start);
		server.once('listening', operatorImageUpscaleProbe.start);
	}
	return server;
}

function glVideoConfigFromEnv(env = process.env) {
	return {
		enabled: env.AI_MODEL_RELAY_GL_VIDEO_SANDBOX_ENABLED === '1',
		backend: env.AI_MODEL_RELAY_GL_VIDEO_BACKEND || 'egl',
		allowProjectShaders: env.AI_MODEL_RELAY_GL_VIDEO_PROJECT_SHADERS === '1',
		rendererExecutable: env.AI_MODEL_RELAY_GL_VIDEO_RENDERER,
		ffmpegExecutable: env.AI_MODEL_RELAY_GL_VIDEO_FFMPEG,
		imageId: env.AI_MODEL_RELAY_GL_VIDEO_IMAGE || '',
		dockerExecutable: env.AI_MODEL_RELAY_GL_VIDEO_DOCKER || '',
		artifactRoot: env.AI_MODEL_RELAY_GL_VIDEO_ARTIFACT_ROOT,
		artifactPrivateRootConfirmed: env.AI_MODEL_RELAY_GL_VIDEO_ARTIFACT_PRIVATE_ROOT_CONFIRMED === '1',
	};
}

function startServer(options = {}) {
	const requestedPort = Number(options.port || process.env.ALORBACH_CODEX_BRIDGE_PORT || 8765);
	resetTempDebugLogs();
	const server = createServer({
		...options,
		renderUploads: options.renderUploads !== undefined ? options.renderUploads : renderUploadConfigFromEnv(),
		blenderSandbox: options.blenderSandbox !== undefined ? options.blenderSandbox : blenderConfigFromEnv(),
		glVideoSandbox: options.glVideoSandbox !== undefined ? options.glVideoSandbox : glVideoConfigFromEnv(),
		remotionSandbox: options.remotionSandbox !== undefined ? options.remotionSandbox : remotionConfigFromEnv(),
		operatorRemotionGpuProbe: options.operatorRemotionGpuProbe === undefined
			? operatorRemotionProbeMode(process.env[OPERATOR_REMOTION_GPU_PROBE_ENV]) : options.operatorRemotionGpuProbe,
		operatorAsrGpuProbe: options.operatorAsrGpuProbe === undefined
			? process.env[OPERATOR_ASR_GPU_PROBE_ENV] : options.operatorAsrGpuProbe,
		operatorImageUpscaleGpuProbe: options.operatorImageUpscaleGpuProbe === undefined
			? process.env[OPERATOR_IMAGE_UPSCALE_GPU_PROBE_ENV] === '1' : options.operatorImageUpscaleGpuProbe,
		operatorMediaGpuProbes: options.operatorMediaGpuProbes === undefined
			? process.env[OPERATOR_MEDIA_GPU_PROBES_ENV] === '1' : options.operatorMediaGpuProbes,
		encodeSandbox: options.encodeSandbox !== undefined ? options.encodeSandbox : encodeConfigFromEnv(),
		asrSandbox: options.asrSandbox !== undefined ? options.asrSandbox : asrConfigFromEnv(),
		upscaleSandbox: options.upscaleSandbox !== undefined ? options.upscaleSandbox : upscaleConfigFromEnv(),
		imageUpscaleSandbox: options.imageUpscaleSandbox !== undefined ? options.imageUpscaleSandbox : imageUpscaleConfigFromEnv(),
		operatorImageUpscaleE2e: options.operatorImageUpscaleE2e !== undefined ? options.operatorImageUpscaleE2e : operatorImageUpscaleConfigFromEnv(),
		persistPairingFailures: options.persistPairingFailures !== false,
	});
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(requestedPort, '127.0.0.1', () => {
			server.off('error', reject);
			sendJobState(server.jobManager);
			resolve({ server, port: server.address().port, pairingCode, persistentPairingCode });
		});
	});
}

	if (require.main === module) {
	if (process.argv.includes('--check')) {
		const status = codex.checkStatus();
		process.stdout.write(JSON.stringify(status, null, 2) + '\n');
		process.exit(status.success ? 0 : 1);
	}
	const portArg = process.argv.find((arg) => arg.indexOf('--port=') === 0);
	const port = portArg ? Number(portArg.replace('--port=', '')) : undefined;
	const startup = (async () => {
		await waitForPairingCodeInitialization();
		return startServer({ port });
	})();
	if (typeof process.send === 'function') attachBridgeShutdown(process, startup.then(result => result.server));
	startup.then((result) => {
		safeProcessSend({ type: 'ready', port: result.port, pairingCode, persistentPairingCode }, { logName: 'server' });
		process.stdout.write(PRODUCT_NAME + ' listening on http://127.0.0.1:' + result.port + '\n');
		if (!persistentPairingCode) process.stdout.write('Pairing code: ' + pairingCode + '\n');
	}).catch((error) => {
		appendLog('server', 'Server failed to start.', { error: safeError(error) });
		safeProcessSend({ type: 'error', message: error && error.message ? error.message : String(error) }, { logName: 'server' });
		process.stderr.write((error && error.message ? error.message : String(error)) + '\n');
		process.exit(1);
	});
}

module.exports = {
	claimServerD3D12QueueSession,
	createServer,
	createStatusEvents,
	createJobManager,
	getPairingCode: () => pairingCode,
	isPersistentPairingCode: () => persistentPairingCode,
	publicStatusProjection,
	startServer,
};

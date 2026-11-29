'use strict';

// Internal file worker only. A trusted coordinator provisions a UUID directory
// under the operator's private root and writes an immutable source.mp4/.webm.
// Root and ancestors require private ACLs; path checks do not replace them.
// Never pass a request-selected root/executable or let clients write the root.
// Quotas below bound one output, not aggregate filesystem usage or free space.
// Source ownership/cleanup and persistent job identity belong to the coordinator.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { once } = require('events');
const { encodeArguments } = require('./local-encode');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_FILE_BYTES = 32 * 1024 ** 3;
function failure(category, code, message, confirmed = true) { return { success: false, category, code, message, termination_confirmed: confirmed }; }
function validLimit(value) { return Number.isSafeInteger(value) && value > 0 && value <= MAX_FILE_BYTES; }
function validate(value) {
	const fields = new Set(['workspace_id', 'preset', 'duration_seconds', 'width', 'source_mime_type']);
	if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !fields.has(key)) || typeof value.workspace_id !== 'string' || !UUID.test(value.workspace_id)) return null;
	const preset = value.preset === undefined ? 'h264-nvenc' : value.preset;
	const duration = value.duration_seconds === undefined ? 600 : value.duration_seconds;
	const width = value.width === undefined ? 1920 : value.width;
	const mime = value.source_mime_type;
	if (!['h264-nvenc', 'hevc-nvenc'].includes(preset) || typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0 || duration > 600 || !Number.isInteger(width) || width < 64 || width > 3840 || width % 2 || !['video/mp4', 'video/quicktime', 'video/webm'].includes(mime)) return null;
	return { preset, duration, width, mime, workspaceId: value.workspace_id };
}
async function privateDirectory(directory) { const stat = await fsp.lstat(directory); return stat.isDirectory() && !stat.isSymbolicLink(); }

async function terminateTree(child) {
	if (!child || !child.pid) { if (child && child.kill) child.kill('SIGKILL'); return true; }
	if (process.platform !== 'win32') {
		try { process.kill(-child.pid, 'SIGKILL'); return true; }
		catch (error) { return error.code === 'ESRCH'; }
	}
	return new Promise((resolve) => {
		// taskkill completion is awaited in addition to the FFmpeg close event.
		const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
		let killer;
		try { killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' }); }
		catch (error) { try { child.kill('SIGKILL'); } catch (killError) {} resolve(false); return; }
		const timer = setTimeout(() => { try { killer.kill('SIGKILL'); child.kill('SIGKILL'); } catch (error) {} resolve(false); }, 5000);
		killer.once('error', () => { clearTimeout(timer); try { child.kill('SIGKILL'); } catch (killError) {} resolve(false); });
		killer.once('close', (code) => {
			clearTimeout(timer);
			if (code !== 0) { try { child.kill('SIGKILL'); } catch (error) {} }
			resolve(code === 0);
		});
	});
}

function createRenderFileEncode(options = {}) {
	const executable = options.executable || process.env.AI_MODEL_RELAY_FFMPEG_PATH || '';
	const root = typeof options.workspaceRoot === 'string' && path.isAbsolute(options.workspaceRoot) ? path.resolve(options.workspaceRoot) : '';
	const maxInputBytes = options.maxInputBytes ?? MAX_FILE_BYTES;
	const maxOutputBytes = options.maxOutputBytes ?? 2 * 1024 ** 3;
	const timeoutMs = options.timeoutMs ?? 15 * 60 * 1000;
	const stopGraceMs = options.stopGraceMs ?? 2000;
	const spawnProcess = options.spawn || spawn;
	const killTree = options.terminate || terminateTree;
	return {
		async run(payload, session = {}) {
			const settings = validate(payload);
			if (!settings) return failure('validation', 'file_encode_payload_invalid', 'A UUID workspace and supported fixed encode options are required.');
			if (!root || !path.isAbsolute(executable) || (process.platform === 'win32' && path.extname(executable).toLowerCase() !== '.exe') || !validLimit(maxInputBytes) || !validLimit(maxOutputBytes) || !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 30 * 60 * 1000 || !Number.isInteger(stopGraceMs) || stopGraceMs < 1 || stopGraceMs > 5000) return failure('configuration', 'file_encode_not_configured', 'The coordinator must configure a private workspace root, absolute FFmpeg executable and bounded limits.');
			if (session.signal && session.signal.aborted) return failure('cancelled', 'local_job_cancelled', 'Encode cancelled.');
			const workspace = path.join(root, settings.workspaceId);
			const source = path.join(workspace, settings.mime === 'video/webm' ? 'source.webm' : 'source.mp4');
			const outputDirectory = path.join(workspace, 'encode-output');
			const temporary = path.join(outputDirectory, `.pending-${crypto.randomUUID()}`);
			const published = path.join(outputDirectory, 'encoded.mp4');
			let ownsOutput = false;
			let committed = false;
			let child;
			let writer;
			let timer;
			let cancelled = false;
			let timedOut = false;
			let outputLimit = false;
			let streamFailed = false;
			let processError = false;
			let stopPromise = null;
			let processClosed = false;
			let closedPromise = null;
			let stopGraceTimer;
			let unconfirmedStop;
			const stopDeadline = new Promise((resolve) => { unconfirmedStop = resolve; });
			let byteCount = 0;
			const stop = () => {
				if (!stopPromise && child && !processClosed) {
					stopPromise = Promise.resolve().then(() => killTree(child)).catch(() => false);
					stopPromise.then(() => {
						// A failed native stop must not wait forever for an exit event.
						// The coordinator MUST retain the GPU reservation on this result.
						if (!processClosed) stopGraceTimer = setTimeout(() => unconfirmedStop(true), stopGraceMs);
					});
				}
				if (child && child.stdio && child.stdio[3]) child.stdio[3].destroy();
				if (writer) writer.destroy();
			};
			const abort = () => { cancelled = true; stop(); };
			try {
				if (!await privateDirectory(root) || !await privateDirectory(workspace)) return failure('configuration', 'file_encode_workspace_invalid', 'The coordinator workspace is unavailable or is not a private directory.');
				const input = await fsp.lstat(source);
				const binary = await fsp.stat(executable);
				if (!input.isFile() || input.isSymbolicLink() || input.nlink !== 1 || input.size < 1 || input.size > maxInputBytes || !binary.isFile()) return failure('validation', 'file_encode_source_invalid', 'The workspace source must be a nonempty, bounded regular file with a single link.');
				try { await fsp.mkdir(outputDirectory, { mode: 0o700 }); ownsOutput = true; }
				catch (error) { return failure('configuration', 'file_encode_output_reserved', 'The workspace output is already reserved or unavailable.'); }
				writer = fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600, highWaterMark: 65536 });
				await once(writer, 'open');
				if (session.signal && session.signal.aborted) return failure('cancelled', 'local_job_cancelled', 'Encode cancelled.');
				child = spawnProcess(executable, encodeArguments(source, 'pipe:3', settings), { cwd: workspace, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'ignore', 'pipe'] });
				closedPromise = new Promise((resolve) => {
					child.once('error', () => { processError = true; });
					child.once('close', (code) => { processClosed = true; resolve(code); });
				});
				let progress = '';
				child.stdout.on('data', (chunk) => {
					progress = (progress + chunk.toString()).slice(-4096);
					const matches = [...progress.matchAll(/(?:^|\n)out_time_us=(\d+)\r?\n/g)];
					if (matches.length && typeof session.setProgress === 'function') { try { session.setProgress(Math.min(99, Number(matches[matches.length - 1][1]) / 1000000 / settings.duration * 100)); } catch (error) {} }
				});
				const bounded = new Transform({ highWaterMark: 65536, transform(chunk, encoding, callback) {
					byteCount += chunk.length;
					if (byteCount > maxOutputBytes) { outputLimit = true; callback(new Error('Output quota exceeded.')); return; }
					callback(null, chunk);
				} });
				const streamed = pipeline(child.stdio[3], bounded, writer).catch(() => { streamFailed = true; stop(); });
				timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
				if (session.signal) { session.signal.addEventListener('abort', abort, { once: true }); if (session.signal.aborted) abort(); }
				const completion = await Promise.race([Promise.all([closedPromise, streamed]), stopDeadline]);
				if (completion === true) return failure('runtime', 'file_encode_termination_unconfirmed', 'Worker exit could not be confirmed; the coordinator must retain its resource reservation and perform recovery.', false);
				const [code] = completion;
				const confirmed = stopPromise ? await stopPromise : true;
				if (!confirmed) return failure('runtime', 'file_encode_termination_unconfirmed', 'The worker closed but process-tree termination could not be confirmed; coordinator recovery is required.', false);
				if (cancelled) return failure('cancelled', 'local_job_cancelled', 'Encode cancelled.');
				if (timedOut) return failure('timeout', 'file_encode_timeout', 'Encode exceeded its runtime limit.');
				if (outputLimit) return failure('runtime', 'file_encode_output_limit', 'Encode exceeded its output quota.');
				if (processError || code !== 0) return failure('runtime', 'file_encode_failed', 'FFmpeg encoding failed; no output was published.');
				if (streamFailed || !byteCount) return failure('runtime', 'file_encode_output_failed', 'The encoded output could not be stored.');
				const handle = await fsp.open(temporary, 'r+');
				try { await handle.sync(); const stat = await handle.stat(); if (stat.size !== byteCount || stat.size > maxOutputBytes) throw new Error('Output changed.'); }
				finally { await handle.close(); }
				if (cancelled || timedOut) return failure(cancelled ? 'cancelled' : 'timeout', cancelled ? 'local_job_cancelled' : 'file_encode_timeout', cancelled ? 'Encode cancelled.' : 'Encode exceeded its runtime limit.');
				// Worker and stream are closed. Publication is the completion boundary:
				// cancellation after this point cannot retroactively undo the result.
				clearTimeout(timer); if (session.signal) session.signal.removeEventListener('abort', abort);
				await fsp.link(temporary, published); committed = true;
				await fsp.unlink(temporary);
				if (process.platform !== 'win32') { const directory = await fsp.open(outputDirectory, 'r'); try { await directory.sync(); } finally { await directory.close(); } }
				if (typeof session.setProgress === 'function') { try { session.setProgress(100); } catch (error) {} }
				return { success: true, termination_confirmed: true, output: { workspace_id: settings.workspaceId, relative_path: 'encode-output/encoded.mp4', mime_type: 'video/mp4', size_bytes: byteCount, preset: settings.preset } };
			} catch (error) {
				if (child && !processClosed) { stop(); if (closedPromise) await Promise.race([closedPromise, stopDeadline]); }
				const confirmed = (!child || processClosed) && (stopPromise ? await stopPromise : true);
				return failure('runtime', committed ? 'file_encode_publication_uncertain' : 'file_encode_io_failed', committed ? 'The output was published but finalization requires coordinator recovery.' : 'The workspace or encoder could not be accessed; no output was published.', confirmed);
			} finally {
				clearTimeout(timer); if (session.signal) session.signal.removeEventListener('abort', abort);
				clearTimeout(stopGraceTimer);
				if (writer && !writer.closed) { const closing = once(writer, 'close').catch(() => {}); writer.destroy(); await closing; }
				if (ownsOutput && !committed) { await fsp.unlink(temporary).catch(() => {}); await fsp.rmdir(outputDirectory).catch(() => {}); }
			}
		},
	};
}

module.exports = { createRenderFileEncode };

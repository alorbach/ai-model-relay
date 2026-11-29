'use strict';

// Internal native host-worker prototype, deliberately not connected to HTTP.
// Fixed FFmpeg arguments do not provide an OS sandbox. New HTTP encoding stays
// disabled until an isolated backend is available; never use this as fallback.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { attachProcessAbort, killProcessTree } = require('./cuda-torch-venv');

const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_DECODE_PIXELS = 3840 * 2160;
const PRESETS = Object.freeze({
	'h264-nvenc': ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '23'],
	'hevc-nvenc': ['-c:v', 'hevc_nvenc', '-preset', 'p4', '-cq', '25'],
});

function failure(category, code, message) { return { success: false, category, code, message }; }

function validatePayload(payload = {}) {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return failure('validation', 'encode_payload_invalid', 'An encode payload is required.');
	const allowed = new Set(['preset', 'duration_seconds', 'width', 'source_mime_type', 'source_base64', 'source_bytes']);
	if (Object.keys(payload).some((key) => !allowed.has(key))) return failure('validation', 'encode_option_unsupported', 'Only uploaded media and the documented encode preset, duration and width options are accepted.');
	const preset = payload.preset || 'h264-nvenc';
	if (!Object.hasOwn(PRESETS, preset)) return failure('validation', 'encode_preset_invalid', 'Choose h264-nvenc or hevc-nvenc.');
	const duration = payload.duration_seconds === undefined ? 600 : payload.duration_seconds;
	const width = payload.width === undefined ? 1920 : payload.width;
	if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0 || duration > 600 || !Number.isInteger(width) || width < 64 || width > 3840 || width % 2) return failure('validation', 'encode_limits_invalid', 'Duration must be at most 600 seconds; width must be an even integer from 64 to 3840.');
	const mime = payload.source_mime_type;
	if (!['video/mp4', 'video/quicktime', 'video/webm'].includes(mime)) return failure('validation', 'encode_source_invalid', 'Upload MP4, QuickTime or WebM media.');
	let bytes = payload.source_bytes;
	if (bytes !== undefined && payload.source_base64 !== undefined) return failure('validation', 'encode_source_invalid', 'Supply exactly one uploaded source.');
	if (bytes === undefined) {
		const encoded = payload.source_base64;
		if (typeof encoded !== 'string' || encoded.length > Math.ceil(MAX_INPUT_BYTES / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return failure('validation', 'encode_source_invalid', 'A bounded base64 media upload is required.');
		bytes = Buffer.from(encoded, 'base64');
	}
	if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_INPUT_BYTES) return failure('validation', 'encode_source_invalid', 'Upload between 1 byte and 64 MiB of media.');
	return { bytes, preset, duration, width, mime };
}

function encodeArguments(input, output, options) {
	const webm = options.mime === 'video/webm';
	return ['-hide_banner', '-nostdin', '-loglevel', 'error', '-max_alloc', '67108864', '-y',
		'-protocol_whitelist', 'file', '-format_whitelist', webm ? 'matroska,webm' : 'mov',
		'-f', webm ? 'matroska' : 'mov', ...(!webm ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []), '-threads', '2', '-max_pixels', String(MAX_DECODE_PIXELS), '-i', input,
		'-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-map_chapters', '-1', '-sn', '-dn',
		'-t', String(options.duration), '-filter_threads', '2', '-filter_complex_threads', '2', '-vf', `scale=${options.width}:2160:force_original_aspect_ratio=decrease:force_divisible_by=2`,
		...PRESETS[options.preset], '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-threads', '2',
		'-movflags', '+frag_keyframe+empty_moov', '-progress', 'pipe:1', '-f', 'mp4', output];
}

function createLocalEncode(options = {}) {
	// Only the local operator can configure an executable. Payloads never select it.
	const executable = options.executable || process.env.AI_MODEL_RELAY_FFMPEG_PATH || '';
	const spawnProcess = options.spawn || spawn;
	const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? Math.min(options.timeoutMs, 30 * 60 * 1000) : 15 * 60 * 1000;
	return {
		validate: validatePayload,
		async run(payload, session = {}) {
			const validated = validatePayload(payload);
			if (validated.success === false) return validated;
			if (!executable || !path.isAbsolute(executable) || !fs.existsSync(executable) || (process.platform === 'win32' && path.extname(executable).toLowerCase() !== '.exe')) return failure('configuration', 'ffmpeg_not_configured', 'The local operator must configure an absolute FFmpeg executable path with NVENC support.');
			if (session.signal && session.signal.aborted) return failure('cancelled', 'local_job_cancelled', 'Encode cancelled.');
			const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'relay-encode-'));
			try {
				const input = path.join(directory, validated.mime === 'video/webm' ? 'source.webm' : 'source.mp4');
				const output = 'pipe:3';
				const outputChunks = [];
				let outputBytes = 0;
				await fs.promises.writeFile(input, validated.bytes, { mode: 0o600 });
				const result = await new Promise((resolve) => {
					let child;
					try { child = spawnProcess(executable, encodeArguments(input, output, validated), { cwd: directory, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] }); }
					catch (error) { resolve(failure('configuration', 'ffmpeg_start_failed', 'FFmpeg could not be started.')); return; }
					let timedOut = false;
					let cancelled = false;
					let outputLimit = false;
					let diagnostics = '';
					let progress = '';
					const timer = setTimeout(() => { timedOut = true; killProcessTree(child); }, timeoutMs);
					const detach = attachProcessAbort(child, session.signal, () => { cancelled = true; });
					child.stdio[3].on('data', (chunk) => {
						if (outputLimit) return;
						outputBytes += chunk.length;
						if (outputBytes > MAX_OUTPUT_BYTES) { outputLimit = true; outputChunks.length = 0; killProcessTree(child); return; }
						outputChunks.push(Buffer.from(chunk));
					});
					child.stdout.on('data', (chunk) => {
						progress = (progress + chunk.toString()).slice(-4096);
						const matches = [...progress.matchAll(/(?:^|\n)out_time_us=(\d+)\r?\n/g)];
						if (matches.length && session.setProgress) session.setProgress(Math.min(99, Number(matches[matches.length - 1][1]) / 1000000 / validated.duration * 100));
					});
					child.stderr.on('data', (chunk) => { diagnostics = (diagnostics + chunk.toString()).slice(-4000); });
					child.once('error', () => { /* close follows error, including spawn failure. */ });
					child.once('close', (code) => {
						clearTimeout(timer); detach();
						if (cancelled) resolve(failure('cancelled', 'local_job_cancelled', 'Encode cancelled.'));
						else if (timedOut) resolve(failure('timeout', 'encode_timeout', 'Encode exceeded its runtime limit.'));
						else if (outputLimit) resolve(failure('runtime', 'encode_output_limit', 'Encode exceeded the 64 MiB output limit.'));
						else if (code !== 0) {
							// Avoid publishing codec diagnostics containing local filesystem paths.
							if (session.appendSessionOutput) session.appendSessionOutput('encode', diagnostics.replaceAll(directory, '<job>'));
							resolve(failure('runtime', 'encode_failed', 'FFmpeg encoding failed. Check local job diagnostics and NVENC availability.'));
						} else resolve({ success: true });
					});
				});
				if (!result.success) return result;
				if (!outputBytes) return failure('runtime', 'encode_output_empty', 'Encode produced no output.');
				const bytes = Buffer.concat(outputChunks, outputBytes);
				if (session.setProgress) session.setProgress(100);
				return { success: true, artifact: { mime_type: 'video/mp4', bytes }, response: { output: { mime_type: 'video/mp4', size_bytes: bytes.length }, provider_details: { provider: 'local-encode', operation: validated.preset } } };
			} catch (error) {
				return failure('runtime', 'encode_io_failed', 'The encode workspace or output could not be accessed.');
			} finally {
				await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {});
			}
		},
	};
}

module.exports = { createLocalEncode, validatePayload, encodeArguments, MAX_INPUT_BYTES, MAX_OUTPUT_BYTES };

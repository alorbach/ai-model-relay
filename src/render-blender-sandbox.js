'use strict';

// Docker-only execution. No host mounts; scene bytes cross bounded stdin.
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { inflateSync } = require('zlib');
const { pipeline } = require('stream/promises');
const { Transform, Writable } = require('stream');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const IMAGE = /^sha256:[a-f0-9]{64}$/;
const STREAM_BOOTSTRAP = '/opt/relay/stream-bootstrap.py';
const OPTIX_BOOTSTRAP_SHA256 = '13e4ee6650a4d45e5acfaa06dae1d9797aff7ea0df7b06da45a0e537fb4ce327';
const OUTPUT_LIMIT = 8 * 1024 * 1024;
const INPUT_LIMIT = 256 * 1024;
function failed(code, confirmed = true) { return { success: false, code, termination_confirmed: confirmed }; }
function crc32(buffer) {
	let crc = 0xffffffff;
	for (const byte of buffer) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
	}
	return (crc ^ 0xffffffff) >>> 0;
}
function validatePng(data, size) {
	if (!Number.isSafeInteger(size) || size < 1 || size > 512 || !Buffer.isBuffer(data) || data.length < 57 || data.length > 2 * 1024 * 1024 || data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('bad-png');
	const retained = [data.subarray(0, 8)], compressed = [];
	let offset = 8, count = 0, channels = 0, idatStarted = false, idatClosed = false, ended = false;
	while (offset < data.length) {
		if (++count > 1024 || offset + 12 > data.length) throw new Error('bad-png-chunk');
		const length = data.readUInt32BE(offset), end = offset + 12 + length;
		if (end > data.length) throw new Error('truncated-png');
		const type = data.toString('latin1', offset + 4, offset + 8), body = data.subarray(offset + 8, end - 4);
		if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) || crc32(data.subarray(offset + 4, end - 4)) !== data.readUInt32BE(end - 4)) throw new Error('bad-png-crc');
		if (count === 1 && type !== 'IHDR') throw new Error('png-header-required');
		if (type === 'IHDR') {
			if (count !== 1 || length !== 13 || body.readUInt32BE(0) !== size || body.readUInt32BE(4) !== size || body[8] !== 8 || ![2, 6].includes(body[9]) || body[10] || body[11] || body[12]) throw new Error('unsupported-png-header');
			channels = body[9] === 6 ? 4 : 3;
		} else if (type === 'IDAT') {
			if (idatClosed) throw new Error('noncontiguous-png-idat');
			idatStarted = true; compressed.push(body);
		} else if (type === 'IEND') {
			if (length !== 0 || !idatStarted || end !== data.length) throw new Error('invalid-png-end');
			ended = true;
		} else {
			if (idatStarted) idatClosed = true;
			if (type[0] === type[0].toUpperCase()) throw new Error('unsupported-critical-png-chunk');
		}
		// Strip all ancillary metadata rather than passing attacker-authored TIFF,
		// compressed text or arbitrary metadata to downstream image consumers.
		if (['IHDR', 'IDAT', 'IEND'].includes(type)) retained.push(data.subarray(offset, end));
		offset = end;
	}
	if (!ended) throw new Error('png-end-required');
	const input = Buffer.concat(compressed), expected = (size * channels + 1) * size;
	const inflated = inflateSync(input, { maxOutputLength: expected + 1, info: true });
	if (inflated.buffer.length !== expected || inflated.engine.bytesWritten !== input.length) throw new Error('invalid-png-image-data');
	for (let row = 0; row < size; row++) if (inflated.buffer[row * (size * channels + 1)] > 4) throw new Error('invalid-png-filter');
	return Buffer.concat(retained);
}
function validate(payload) {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(k => !['workspace_id', 'backend', 'frames', 'size', 'samples'].includes(k))) return null;
	const { workspace_id: id, backend = 'cuda', frames = 1, size = 256, samples = 8 } = payload;
	if ((typeof id !== 'string' || !UUID.test(id)) || backend !== 'cuda' || !Number.isInteger(frames) || frames < 1 || frames > 3 || !Number.isInteger(size) || size < 64 || size > 512 || !Number.isInteger(samples) || samples < 1 || samples > 32) return null;
	return { id, frames, size, samples };
}
// Operator limits are separate from scene data and copied before execution.
function sandboxLimits(value = {}) {
	const defaults = { cpu_limit: 2, cpu_threads: 2, cpu_shares: 128, nice: 10, gpu_frame_pause_ms: 100, max_frames: 300, max_input_bytes: 256 * 1024 ** 2, memory_bytes: 5 * 1024 ** 3, max_output_bytes: 3 * 1024 ** 3 };
	const bounds = { cpu_limit: [0.25, 8], cpu_threads: [1, 32], cpu_shares: [2, 1024], nice: [0, 19], gpu_frame_pause_ms: [0, 10000], max_frames: [1, 3600], max_input_bytes: [1024 ** 2, 8 * 1024 ** 3], memory_bytes: [5 * 1024 ** 3, 16 * 1024 ** 3], max_output_bytes: [1024 ** 2, 40 * 1024 ** 3], timeout_ms: [1, 86400000] };
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid-limits');
	const result = { ...defaults };
	for (const [key, [min, max]] of Object.entries(bounds)) {
		if (value[key] === undefined) continue;
		const n = value[key];
		if (!Number.isFinite(n) || n < min || n > max || (key === 'cpu_limit' ? !Number.isInteger(n * 4) : !Number.isSafeInteger(n))) throw new Error('invalid-limits');
		result[key] = n;
	}
	if (result.max_input_bytes % (1024 ** 2) || result.memory_bytes % (1024 ** 3) || result.memory_bytes < result.max_input_bytes + 4 * 1024 ** 3) throw new Error('invalid-limits');
	return Object.freeze(result);
}
function validateStreamSettings(payload, limits) {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(k => !['upload_id', 'input_type', 'project_file', 'frame_start', 'frame_end', 'frame_step', 'width', 'height', 'fps', 'samples', 'backend', 'output_format'].includes(k))) return null;
	const { upload_id, input_type, frame_start = 1, frame_end = 1, frame_step = 1, width = 1080, height = 1920, fps = 30, samples = 8, backend = 'cuda', output_format = 'png_zip' } = payload;
	const integer = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
	if (input_type === 'project_zip') {
		const file = payload.project_file;
		if (typeof file !== 'string' || !file.toLowerCase().endsWith('.blend') || Buffer.byteLength(file) > 1024 || file.normalize('NFC') !== file || /[\\:\x00-\x1f\x7f]/.test(file) || file.split('/').length > 32 || file.split('/').some(p => !p || p === '.' || p === '..' || /[ .]$/.test(p))) return null;
	} else if (payload.project_file !== undefined) return null;
	if (!UUID.test(upload_id || '') || !['blend', 'python', 'project_zip'].includes(input_type) || !['cuda', 'optix'].includes(backend) || !['png_zip', 'mp4', 'both'].includes(output_format) || !integer(frame_start, 1, 1000000) || !integer(frame_end, frame_start, 1000000) || !integer(frame_step, 1, 1000000) || Math.floor((frame_end - frame_start) / frame_step) + 1 > (limits?.max_frames ?? 300) || !integer(width, 64, 3840) || !integer(height, 64, 3840) || width * height > 8294400 || !integer(fps, 1, 60) || !integer(samples, 1, 128) || (output_format !== 'png_zip' && (width % 2 || height % 2))) return null;
	return { upload_id, input_type, ...(input_type === 'project_zip' ? { project_file: payload.project_file } : {}), frame_start, frame_end, frame_step, width, height, fps, samples, backend, output_format };
}
async function readScene(openScene, id, signal) {
	let abandoned = false, acquisitionTimer, acquisitionAbort;
	const opened = Promise.resolve().then(() => openScene(id, { signal })).then(stream => {
		if (abandoned) stream?.destroy?.();
		return stream;
	});
	let stream;
	try {
		stream = await new Promise((resolve, reject) => {
			acquisitionAbort = () => { abandoned = true; reject(new Error('cancelled')); };
			acquisitionTimer = setTimeout(() => { abandoned = true; reject(new Error('input-timeout')); }, 5000);
			signal?.addEventListener('abort', acquisitionAbort, { once: true });
			opened.then(resolve, reject);
			if (signal?.aborted) acquisitionAbort();
		});
	} finally { clearTimeout(acquisitionTimer); signal?.removeEventListener('abort', acquisitionAbort); }
	if (!stream || typeof stream.destroy !== 'function' || !stream[Symbol.asyncIterator]) throw new Error('opened-readable-required');
	const parts = []; let size = 0;
	const abort = () => stream.destroy(new Error('cancelled'));
	signal?.addEventListener('abort', abort, { once: true });
	const timer = setTimeout(() => stream.destroy(new Error('input-timeout')), 5000);
	try {
		if (signal?.aborted) abort();
		for await (const chunk of stream) {
			const part = Buffer.from(chunk); size += part.length;
			if (size > INPUT_LIMIT) throw new Error('input-limit');
			parts.push(part);
		}
		if (!size) throw new Error('empty-scene');
		const header = Buffer.alloc(4); header.writeUInt32BE(size);
		return Buffer.concat([header, ...parts]);
	} finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); stream.destroy(); }
}
function pngFrames(stdout, settings, maxOutputBytes) {
	const frames = new Map();
	let outputBytes = 0;
	for (const line of stdout.toString('utf8').split('\n')) {
		if (!line.startsWith('RELAY_FRAME:')) continue;
		const item = JSON.parse(line.slice(12));
		if (!item || Object.keys(item).sort().join(',') !== 'data,index' || !Number.isInteger(item.index) || item.index < 1 || item.index > settings.frames || frames.has(item.index) || typeof item.data !== 'string' || item.data.length > 2796204 || /[^A-Za-z0-9+/=]/.test(item.data)) throw new Error('bad-frame');
		const data = Buffer.from(item.data, 'base64');
		if (data.toString('base64') !== item.data) throw new Error('bad-base64');
		const validated = validatePng(data, settings.size);
		outputBytes += validated.length;
		if (outputBytes > maxOutputBytes) throw new Error('output-limit');
		frames.set(item.index, validated);
	}
	if (frames.size !== settings.frames) throw new Error('missing-frame');
	return [...frames].sort((a, b) => a[0] - b[0]).map(([index, data]) => ({ index, mime_type: 'image/png', data }));
}
function observeRenderProgress(totalFrames, timeoutMs, report, onOptixSelected) {
	const marker = /^relay-blender-render-v1 (start|frame ([1-9]\d{0,3}) (0|[1-9]\d{0,7}) (0|[1-9]\d{0,7}))\r?$/;
	let line = '', overlong = false, startedAt, frames = 0, elapsedMs = 0, renderMs = 0;
	function readLine() {
		if (/^relay-blender-render-v1 backend optix\r?$/.test(line)) {
			if (startedAt === undefined) onOptixSelected?.();
			return;
		}
		const match = marker.exec(line);
		if (!match) return;
		if (match[1] === 'start') {
			if (startedAt !== undefined) return;
			startedAt = Date.now();
		} else {
			const frame = Number(match[2]), elapsed = Number(match[3]), duration = Number(match[4]);
			if (startedAt === undefined || frame !== frames + 1 || elapsed > timeoutMs || duration > elapsed - elapsedMs) return;
			frames = frame;
			elapsedMs = elapsed;
			renderMs += duration;
		}
		report(frames, {
			started_at: new Date(startedAt).toISOString(),
			ended_at: frames === totalFrames ? new Date(startedAt + elapsedMs).toISOString() : null,
			elapsed_seconds: elapsedMs / 1000,
			seconds_per_frame: frames ? Math.round(renderMs / frames) / 1000 : null,
		});
	}
	return chunk => {
		if (frames === totalFrames) return;
		for (const [index, part] of chunk.toString('latin1').split('\n').entries()) {
			if (index > 0) {
				if (!overlong) readLine();
				if (frames === totalFrames) return;
				line = '';
				overlong = false;
			}
			overlong ||= line.length + part.length > 64;
			if (!overlong) line += part;
		}
	};
}
function createBlenderSandbox(options = {}) {
	const openScene = options.openScene;
	const labTrustedPythonOnly = options.labTrustedPythonOnly === true;
	const executable = options.dockerExecutable || '';
	const image = options.imageId || '';
	const optixImage = options.optixImageId || '';
	const timeout = options.timeoutMs ?? 60000;
	const streamTimeout = options.streamTimeoutMs ?? 1800000;
	// An explicitly configured operator timeout is a hard ceiling. With no
	// override, persisted profiles may use the full 24-hour supported range.
	const streamTimeoutCap = options.streamTimeoutMs === undefined ? 86400000 : options.streamTimeoutMs;
	const streamTimeoutCapValid = Number.isSafeInteger(streamTimeoutCap) && streamTimeoutCap >= 1 && streamTimeoutCap <= 86400000;
	const optixVerified = options.optixVerified === true && IMAGE.test(optixImage) && streamTimeoutCapValid;
	const platform = options.platform || process.platform;
	const spawnProcess = options.spawn || spawn;
	let occupied = false;
	let quarantined = false;
	function cli(args, { signal, input, output, preserveOutputOnTimeout = false, limit = 65536, duration = 10000, onStderr } = {}) {
		return new Promise(resolve => {
			let child, timer, finished = false, reason = '', bytes = 0, buffers = [], stderrBytes = 0, transfer = Promise.resolve();
			// Do not wait for a killed/hung attach CLI to acknowledge cancellation.
			// The caller must immediately stop the actual container through the daemon.
			const stop = why => { if (!reason) reason = why; if (child) { try { child.kill('SIGKILL'); } catch {} } finish(-1); };
			const abort = () => stop('cancelled');
			const outputFailure = () => stop('stream_error');
			const finish = (code) => { if (finished) return; finished = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); if (reason) { child?.stdout.destroy(); child?.stdin?.destroy(); input?.destroy?.(); } Promise.resolve(transfer).catch(() => { reason = reason || 'stream_error'; }).then(() => { output?.removeListener('error', outputFailure); resolve({ ok: code === 0 && !reason, code, reason, stdout: Buffer.concat(buffers) }); }); };
			try {
				// No inherited DOCKER_HOST, DOCKER_CONTEXT, DOCKER_CONFIG, proxy, token,
				// or user credential environment. Only the operator's default local socket.
				child = spawnProcess(executable, ['--host', platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock', ...args], { shell: false, windowsHide: true, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', ...(platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) }, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
				if (input) { child.stdin.on('error', () => stop('stdin_error')); if (input[Symbol.asyncIterator]) pipeline(input, child.stdin).catch(() => stop('stdin_error')); else child.stdin.end(input); }
				if (output) {
					const bound = new Transform({ transform(data, encoding, done) { bytes += data.length; done(bytes > limit ? new Error('output_limit') : null, data); } });
					if (preserveOutputOnTimeout) {
						// Decouple attach-CLI destruction from the private artifact feed.
						// Forward write callbacks preserve backpressure; only runStream's
						// confirmed lifecycle result may authorize EOF at the route gate.
						const sink = new Writable({ highWaterMark: 65536, write(data, encoding, done) { output.write(data, done); } });
						output.once('error', outputFailure);
						transfer = pipeline(child.stdout, bound, sink);
					} else transfer = pipeline(child.stdout, bound, output, { end: false });
					transfer.catch(() => stop(bytes > limit ? 'output_limit' : 'stream_error'));
				} else child.stdout.on('data', data => { bytes += data.length; if (bytes > limit) stop('output_limit'); else buffers.push(Buffer.from(data)); });
				child.stderr.on('data', data => {
					if (finished) return;
					stderrBytes += data.length;
					if (stderrBytes > (output ? 64 : 1) * 1024 * 1024) stop('output_limit');
					else {
						try { onStderr?.(data); } catch { /* Telemetry cannot affect execution or artifact validation. */ }
					}
				});
				child.once('error', () => { reason = reason || 'cli_error'; finish(-1); });
				child.once('close', finish);
				if (finished) return;
				timer = setTimeout(() => { stop('timeout'); }, duration);
				signal?.addEventListener('abort', abort, { once: true });
				if (signal?.aborted) abort();
			} catch { finish(-1); }
		});
	}
	async function removeContainer(name) {
		// Killing the attached CLI never counts as terminating Blender. The daemon
		// must remove the complete container before this runner can release its lane.
		const removed = await cli(['container', 'rm', '--force', name]);
		if (removed.ok && removed.stdout.toString().trim() === name) return true;
		// A rejected create need not have produced a container. Require a fresh,
		// successful daemon inventory with an exact generated-name filter; never
		// interpret a CLI failure/error string alone as proof of absence.
		const inventory = await cli(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}']);
		return inventory.ok && inventory.stdout.toString().trim() === '';
	}
	return {
		availability() {
			const operational = labTrustedPythonOnly && ['linux', 'win32'].includes(platform) && path.isAbsolute(executable) && IMAGE.test(image) && Number.isSafeInteger(timeout) && timeout >= 1 && timeout <= 3600000 && !quarantined;
			return { operational, gpu_memory_isolated: false, cuda: 'operator_opt_in', optix: operational && optixVerified ? 'operator_verified' : 'unavailable', eevee: 'unvalidated', host_mounts: false, quarantined };
		},
		async verifyVideo(settings, input, signal, limits = {}) {
			let resources; try { resources = sandboxLimits(limits); } catch { input.destroy?.(); return failed('blender_operator_configuration_required'); }
			const frameCount = Math.floor((settings.frame_end - settings.frame_start) / settings.frame_step) + 1;
			const verificationTimeout = Math.min(resources.timeout_ms ?? 86400000, Math.max(300000, (Number.isFinite(frameCount) ? frameCount : 1) * 3000 + 180000));
			const name = `relay-blender-verify-${crypto.randomUUID()}`;
			let attempted = false, result = failed('blender_video_invalid');
			try {
				attempted = true;
				const created = await cli(['container', 'create', '--interactive', '--name', name, '--pull', 'never', '--runtime', 'runc', '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--cpus', String(resources.cpu_limit), '--cpu-shares', String(resources.cpu_shares), '--memory', '1g', '--memory-swap', '1g', '--pids-limit', '64', '--ulimit', 'core=0', '--ulimit', 'fsize=536870912:536870912', '--log-driver', 'none', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=576m,mode=1777', '--env', 'NVIDIA_VISIBLE_DEVICES=void', '--env', `RELAY_VERIFY_SETTINGS=${JSON.stringify(settings)}`, '--env', `RELAY_CPU_THREADS=${resources.cpu_threads}`, '--entrypoint', '/usr/bin/nice', image, '-n', String(resources.nice), '/usr/bin/python3', '/opt/relay/verify-video.py']);
				if (!created.ok || !/^[a-f0-9]{64}\s*$/.test(created.stdout.toString())) throw new Error('create-failed');
				const checked = await cli(['container', 'start', '--attach', '--interactive', name], { signal, input, limit: 128, duration: verificationTimeout });
				if (checked.ok && checked.stdout.toString().trim() === 'RELAY_VIDEO_OK') {
					const inspected = await cli(['container', 'inspect', '--format', '{{json .State}}', name]);
					let state; try { state = JSON.parse(inspected.stdout.toString()); } catch {}
					if (inspected.ok && state?.Running === false && state.Status === 'exited' && state.ExitCode === 0 && state.OOMKilled === false) result = { success: true, termination_confirmed: true };
				}
			} catch { /* Opaque verification failure, never return media parser logs. */ }
			finally {
				input.destroy?.();
				if (attempted && !await removeContainer(name)) { quarantined = true; result = failed('blender_verifier_termination_unconfirmed', false); }
			}
			return result;
		},
		async runStream(payload, session, input, output, limits = {}, onRenderProgress) {
			let resources; try { resources = sandboxLimits(limits); } catch { input.destroy?.(); return failed('blender_operator_configuration_required'); }
			const settings = validateStreamSettings(payload, resources);
			const jobTimeout = Math.min(resources.timeout_ms ?? streamTimeout, streamTimeoutCap);
			if (!settings) return failed('blender_payload_invalid');
			if (!this.availability().operational || !streamTimeoutCapValid || !Number.isSafeInteger(jobTimeout) || jobTimeout < 1 || jobTimeout > 86400000) return failed('blender_operator_configuration_required', !quarantined);
			const usesOptix = settings.backend === 'optix';
			if (usesOptix && !optixVerified) return failed('blender_optix_unavailable');
			if (occupied) return failed('blender_busy');
			if (session.signal?.aborted) return failed('blender_cancelled');
			occupied = true;
			const name = `relay-blender-${crypto.randomUUID()}`;
			let attempted = false, result = failed('blender_sandbox_failed');
			try {
				attempted = true;
				// Check the worker on the read-only image before Blender reads any uploaded scene.
				const preflight = usesOptix ? `printf '%s\\n' '${OPTIX_BOOTSTRAP_SHA256}  ${STREAM_BOOTSTRAP}' | /usr/bin/sha256sum --check --status - || exit 1; ` : '';
				const command = `${preflight}exec 3>&1; exec /usr/bin/nice -n ${resources.nice} /opt/blender/blender --threads ${resources.cpu_threads} --background --factory-startup --disable-autoexec --python-exit-code 1 --python ${STREAM_BOOTSTRAP} 1>&2`;
				const created = await cli(['container', 'create', '--interactive', '--name', name, '--pull', 'never', '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--gpus', 'device=0', '--cpus', String(resources.cpu_limit), '--cpu-shares', String(resources.cpu_shares), '--memory', String(resources.memory_bytes), '--memory-swap', String(resources.memory_bytes), '--pids-limit', '128', '--shm-size', '64m', '--ulimit', 'core=0', '--ulimit', `fsize=${Math.max(536870912, resources.max_input_bytes)}:${Math.max(536870912, resources.max_input_bytes)}`, '--stop-timeout', '1', '--log-driver', 'none', '--tmpfs', `/tmp:rw,nosuid,nodev,noexec,size=${resources.max_input_bytes + 512 * 1024 ** 2},mode=1777`, '--tmpfs', '/output:rw,nosuid,nodev,noexec,size=768m,mode=1777', '--env', `RELAY_STREAM_SETTINGS=${JSON.stringify(settings)}`, '--env', `RELAY_MAX_INPUT_BYTES=${settings.input_type === 'python' ? Math.min(resources.max_input_bytes, 256 * 1024 ** 2) : resources.max_input_bytes}`, '--env', `RELAY_CPU_THREADS=${resources.cpu_threads}`, '--env', `RELAY_GPU_FRAME_PAUSE_MS=${resources.gpu_frame_pause_ms}`, '--entrypoint', '/bin/sh', usesOptix ? optixImage : image, '-c', command]);
				if (!created.ok || !/^[a-f0-9]{64}\s*$/.test(created.stdout.toString())) throw new Error('create-failed');
				const totalFrames = Math.floor((settings.frame_end - settings.frame_start) / settings.frame_step) + 1;
				let sawOptixSelection = false;
				const onStderr = onRenderProgress || usesOptix ? observeRenderProgress(totalFrames, jobTimeout, (frames, stats) => {
					if (!usesOptix || sawOptixSelection) onRenderProgress?.(frames, stats);
				}, () => { sawOptixSelection = true; }) : undefined;
				const execution = await cli(['container', 'start', '--attach', '--interactive', name], { signal: session.signal, input, output, preserveOutputOnTimeout: settings.output_format === 'png_zip', limit: resources.max_output_bytes, duration: jobTimeout, onStderr });
				// A missing selection marker can expose misconfiguration. Trusted scene Python can
				// write to stderr and generate artifacts, so this marker cannot attest to rendering.
				if (usesOptix && !sawOptixSelection && (execution.ok || execution.reason === 'timeout')) result = failed('blender_optix_unconfirmed');
				else if (!execution.ok) result = failed(`blender_${execution.reason || 'render_failed'}`);
				else {
					const inspected = await cli(['container', 'inspect', '--format', '{{json .State}}', name]);
					let state; try { state = JSON.parse(inspected.stdout.toString()); } catch {}
					result = inspected.ok && state?.Running === false && state.Status === 'exited' && state.ExitCode === 0 && state.OOMKilled === false ? { success: true, termination_confirmed: true } : failed('blender_exit_unconfirmed');
				}
			} catch { result = failed('blender_sandbox_failed'); }
			finally {
				input.destroy?.();
				if (attempted && !await removeContainer(name)) { quarantined = true; result = failed('blender_termination_unconfirmed', false); }
				occupied = quarantined;
			}
			return result;
		},
		async run(payload, session = {}, sceneSource = openScene, limits = {}) {
			let resources; try { resources = sandboxLimits(limits); } catch { return failed('blender_operator_configuration_required'); }
			const jobTimeout = Math.min(timeout, resources.timeout_ms ?? timeout);
			const settings = validate(payload);
			if (!settings) return failed('blender_payload_invalid');
			// Docker does not bound GPU VRAM/time. Python can replace handlers and
			// render settings, so only an explicit local operator lab may opt in to
			// executing its own trusted scenes. This option is never a payload field.
			if (!labTrustedPythonOnly) return failed('blender_untrusted_python_gpu_isolation_unavailable');
			if (!['linux', 'win32'].includes(platform) || typeof sceneSource !== 'function' || !path.isAbsolute(executable) || !IMAGE.test(image) || !Number.isSafeInteger(jobTimeout) || jobTimeout < 1 || jobTimeout > 86400000) return failed('blender_operator_configuration_required');
			if (occupied || quarantined) return failed(quarantined ? 'blender_termination_quarantined' : 'blender_busy', !quarantined);
			if (session.signal?.aborted) return failed('blender_cancelled');
			occupied = true;
			const name = `relay-blender-${crypto.randomUUID()}`;
			let created = false;
			let createAttempted = false;
			let result;
			try {
				// Inline scenes keep the bootstrap's stricter 256KiB input policy.
				const input = await readScene(sceneSource, settings.id, session.signal);
				if (session.signal?.aborted) return failed('blender_cancelled');
				createAttempted = true;
				const create = await cli(['container', 'create', '--interactive', '--name', name, '--pull', 'never', '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--gpus', 'device=0', '--cpus', String(resources.cpu_limit), '--cpu-shares', String(resources.cpu_shares), '--memory', String(resources.memory_bytes), '--memory-swap', String(resources.memory_bytes), '--pids-limit', '128', '--shm-size', '64m', '--ulimit', 'core=0', '--ulimit', 'fsize=16777216:16777216', '--stop-timeout', '1', '--log-driver', 'none', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=512m,mode=1777', '--tmpfs', '/output:rw,nosuid,nodev,noexec,size=64m,mode=1777', '--env', `RELAY_FRAMES=${settings.frames}`, '--env', `RELAY_SIZE=${settings.size}`, '--env', `RELAY_SAMPLES=${settings.samples}`, '--env', `RELAY_GPU_FRAME_PAUSE_MS=${resources.gpu_frame_pause_ms}`, '--entrypoint', '/usr/bin/nice', image, '-n', String(resources.nice), '/opt/blender/blender', '--threads', String(resources.cpu_threads), '--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1', '--python', '/opt/relay/bootstrap.py']);
				created = create.ok && /^[a-f0-9]{64}\s*$/.test(create.stdout.toString());
				if (!created) throw new Error('create-failed');
				// Bound the wire/log buffer separately; base64 overhead is not PNG output.
				const execution = await cli(['container', 'start', '--attach', '--interactive', name], { signal: session.signal, input, limit: OUTPUT_LIMIT, duration: jobTimeout });
				if (!execution.ok) result = failed(`blender_${execution.reason || 'render_failed'}`);
				else {
					const inspected = await cli(['container', 'inspect', '--format', '{{json .State}}', name]);
					let state;
					try { state = JSON.parse(inspected.stdout.toString()); } catch {}
					if (!inspected.ok || !state || state.Running !== false || state.Status !== 'exited' || state.ExitCode !== 0 || state.OOMKilled !== false) result = failed('blender_exit_unconfirmed');
					else result = { success: true, backend: 'cuda', frames: pngFrames(execution.stdout, settings, resources.max_output_bytes), termination_confirmed: true };
				}
			} catch (error) { result = failed(error.message === 'output-limit' ? 'blender_output_limit' : 'blender_sandbox_failed'); }
			finally {
				if (createAttempted) {
					const stopped = await removeContainer(name);
					if (!stopped) { quarantined = true; result = failed('blender_termination_unconfirmed', false); }
				}
				occupied = quarantined;
			}
			return result;
		},
	};
}
module.exports = { createBlenderSandbox, validatePng, validateStreamSettings };

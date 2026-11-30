'use strict';

// Historical isolated-server procedure retained with its recorded evidence.
// Its private JobManager cannot coordinate with a running Relay.
throw new Error('Isolated GPU acceptance is disabled: use the existing Relay HTTP shared queue for video acceptance.');

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Transform, Readable } = require('stream');
const { createDockerHarness, cleanupAcceptance, listenLoopback } = require('./relay-server-e2e-lifecycle');
const { EXPERIMENT_IMAGE, createUpscaleVideoSandbox, MAX_INPUT_BYTES, MAX_OUTPUT_BYTES } = require('../src/upscale-video-sandbox');
const [dockerExecutable, reportPath] = process.argv.slice(2);
for (const value of [dockerExecutable, reportPath]) assert.ok(path.isAbsolute(value || ''), 'Absolute Docker and report paths required');
const host = process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const report = { state: 'failed', timestamp: new Date().toISOString(), image_id: EXPERIMENT_IMAGE,
  scope: 'Synthetic adversarial and cancellation samples; no general hostile-media or OOM safety claim',
  production_activation: false, configured_shared_budget_bytes: 1024 ** 3 };
const children = [], gpuNames = [], tileNames = new Set();
let forgedOutput, forgedTransportCount = 0, root, server, harness, failure;
function actualSpawn(executable, args, options) {
  assert.equal(executable, dockerExecutable);
  assert.deepEqual(Object.keys(options.env).sort(), ['DOCKER_CONFIG', 'HOME', 'PATH', ...(process.platform === 'win32' ? ['SystemRoot'] : [])].sort());
  const command = args.slice(2), operation = command[1];
  if (operation === 'create') {
    const name = command[command.indexOf('--name') + 1];
    if (name.startsWith('relay-upscale-') && !name.startsWith('relay-upscale-verify-')) gpuNames.push(name);
  }
  const child = spawn(executable, args, options), record = { operation, name: operation === 'start' ? command.at(-1) : undefined, closed: false };
  children.push(record); child.once('close', (code, signal) => { record.closed = true; record.code = code; record.signal = signal; });
  if (operation === 'start') {
    const name = command.at(-1); let tail = '';
    child.stderr.on('data', chunk => { tail = (tail + chunk.toString()).slice(-512); if (/Tile\s+\d+\//.test(tail)) tileNames.add(name); });
    if (forgedOutput && gpuNames.includes(name)) {
      const bytes = forgedOutput; forgedOutput = undefined; forgedTransportCount++;
      const replacement = new Transform({ transform(chunk, enc, cb) { cb(); }, flush(cb) { this.push(bytes); cb(); } });
      child.stdout = child.stdout.pipe(replacement);
    }
  }
  return child;
}

async function fixture() {
  const name = 'relay-adversarial-fixture-' + crypto.randomUUID();
  const program = String.raw`
import base64, json, runpy, sys, tempfile
from pathlib import Path
from fractions import Fraction
import av
import numpy as np
sys.path.insert(0, '/opt/relay')
fixture = runpy.run_path('/opt/relay/experiment-acceptance.py')['fixture']
def custom(file, codec='ffv1', sound=None, second=False, large=False):
    with av.open(str(file), 'w', format='matroska') as output:
        video = output.add_stream(codec, rate=25)
        video.width = video.height = 256 if large else 32
        video.pix_fmt = 'yuv420p'
        video.codec_context.thread_count = 2
        video.time_base = video.codec_context.time_base = Fraction(1, 1000)
        audio = output.add_stream(sound, rate=48000) if sound else None
        if audio: audio.layout = 'mono'
        extra = output.add_stream('ffv1', rate=25) if second else None
        if extra:
            extra.width = extra.height = 32
            extra.pix_fmt = 'yuv420p'
            extra.codec_context.thread_count = 2
        for i in range(480 if large else 4):
            image = np.full((video.height, video.width, 3), (i * 31) % 256, dtype=np.uint8)
            frame = av.VideoFrame.from_ndarray(image, format='bgr24')
            frame.pts, frame.time_base = i * 40, Fraction(1, 1000)
            for packet in video.encode(frame):
                packet.duration = 40
                output.mux(packet)
            if audio:
                frame = av.AudioFrame.from_ndarray(np.zeros((1, 1920), dtype=np.int16), format='s16', layout='mono')
                frame.sample_rate = 48000
                frame.pts, frame.time_base = i * 1920, Fraction(1, 48000)
                for packet in audio.encode(frame): output.mux(packet)
        for packet in video.encode(): output.mux(packet)
        if audio:
            for packet in audio.encode(): output.mux(packet)
        if extra:
            frame = av.VideoFrame.from_ndarray(np.zeros((32, 32, 3), dtype=np.uint8), format='bgr24')
            frame.pts, frame.time_base = 0, Fraction(1, 1000)
            for packet in extra.encode(frame): output.mux(packet)
            for packet in extra.encode(): output.mux(packet)
with tempfile.TemporaryDirectory(dir='/tmp') as directory:
    folder = Path(directory)
    result = {}
    for kind in ('valid', 'unsupported_video', 'unsupported_audio', 'extra_video', 'long'):
        file = folder / (kind + '.mkv')
        if kind == 'valid': fixture(file, True)
        elif kind == 'unsupported_video': custom(file, codec='mpeg4')
        elif kind == 'unsupported_audio': custom(file, sound='flac')
        elif kind == 'extra_video': custom(file, second=True)
        else: custom(file, large=True)
        result[kind] = base64.b64encode(file.read_bytes()).decode('ascii')
    print(json.dumps(result))
`;
  await harness.cli(['container', 'create', '--name', name, '--pull', 'never', '--runtime', 'runc', '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--pids-limit', '64', '--cpus', '2', '--memory', '3g', '--memory-swap', '3g', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=512m,mode=1777', '--env', 'NVIDIA_VISIBLE_DEVICES=void', '--entrypoint', '/usr/local/bin/python', EXPERIMENT_IMAGE, '-c', program]);
  const data = JSON.parse((await harness.cli(['container', 'start', '--attach', name], 8 * 1024 ** 2)).toString());
  await harness.cli(['container', 'rm', '--force', name]);
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, Buffer.from(value, 'base64')]));
}

async function main() {
  harness = createDockerHarness({ dockerExecutable, host, spawnProcess: actualSpawn });
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-server-e2e-upscale-'));
  const state = path.join(root, 'state'); fs.mkdirSync(state, { mode: 0o700 }); fs.writeFileSync(path.join(state, 'state.json'), '{}', { mode: 0o600 });
  process.env.AI_MODEL_RELAY_STATE_DIR = state;
  const { createServer } = require('../src/server');
  const { normalizeBlender } = require('../src/relay-settings');
  const { JobManager } = require('../src/job-manager');
  const fixtures = await fixture();
  const origin = 'https://upscale-acceptance.invalid', token = crypto.randomBytes(32).toString('hex');
  const security = { MAX_BODY_BYTES: 12 * 1024 ** 2, normalizeOrigin: v => v === origin ? origin : '',
    isLocalAddress: req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress),
    getPairing: v => v === origin ? { token } : null, validateBridgeToken: (v, secret) => v === origin && secret === token };
  const settings = { blender: normalizeBlender({ storage: { max_total_bytes: 1024 ** 3 } }), cli_paths: {} };
  const jobManager = new JobManager();
  const config = { enabled: true, dockerExecutable, imageId: EXPERIMENT_IMAGE, spawn: harness.trackedSpawn, timeoutMs: 120000,
    artifactRoot: path.join(root, 'upscale-artifacts'), artifactPrivateRootConfirmed: true,
    // Test-only injection opens this isolated dispatcher. Flags are not evidence.
    validationEvidence: { image_id: EXPERIMENT_IMAGE, cuda_upscale_verified: true, independent_video_verifier_verified: true, cancellation_removal_verified: true, hostile_input_limits_verified: true } };
  server = createServer({ security, jobManager, backends: {}, codex: {}, statusCache: {}, backgroundRefresh: false,
    relaySettings: { settings: () => settings }, renderCapabilities: { snapshot: async () => ({ success: true }) },
    renderUploads: { enabled: true, root: path.join(root, 'uploads'), privateRootConfirmed: true }, upscaleSandbox: config,
    localUpscale: { upscale: () => { throw new Error('Host upscale must not be called'); } } });
  await listenLoopback(server);
  function call(target, body, method = 'POST', extra = {}) {
    const bytes = Buffer.isBuffer(body) ? body : body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: target, method,
        headers: { Origin: origin, 'X-Alorbach-Bridge-Token': token, 'Content-Type': 'application/json', 'Content-Length': bytes.length, ...extra } }, res => {
        const parts = []; res.on('data', chunk => parts.push(chunk)); res.on('error', reject);
        res.on('end', () => { const data = Buffer.concat(parts); try { resolve({ status: res.statusCode, bytes: data,
          body: res.headers['content-type']?.startsWith('application/json') ? JSON.parse(data.toString() || '{}') : undefined }); } catch (error) { reject(error); } });
      }); req.setTimeout(150000, () => req.destroy(new Error('Acceptance HTTP timeout'))); req.on('error', reject); req.end(bytes);
    });
  }
  const caps = async () => { const value = await call('/v1/relay/render/capabilities', undefined, 'GET'); assert.equal(value.status, 200); return value.body; };
  const budget = async () => (await caps()).blender_sandbox.storage;
  assert.equal((await caps()).upscale_sandbox.operational, true);
  assert.equal((await budget()).max_total_bytes, 1024 ** 3);
  report.create_server_dispatcher = { isolated_state: true, loopback_ephemeral_port: true, shared_budget_observed: await budget() };
  async function upload(bytes) {
    const chunkSize = Math.min(bytes.length, 1024 ** 2);
    const created = await call('/v1/relay/render/uploads', { total_bytes: bytes.length, chunk_bytes: chunkSize, sha256: sha(bytes) });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.upload.id, url = '/v1/relay/render/uploads/' + id;
    for (let offset = 0, index = 0; offset < bytes.length; offset += chunkSize, index++) {
      const data = bytes.subarray(offset, offset + chunkSize);
      assert.equal((await call(url + '/chunks/' + index, data, 'PUT', { 'Content-Type': 'application/octet-stream', 'X-Upload-SHA256': sha(data) })).status, 200);
    }
    assert.equal((await call(url + '/complete')).status, 200);
    return { id, url };
  }
  async function submit(source, requestId, scale = 2, target = '/v1/relay/jobs/render/upscale') {
    const response = await call(target, { request_id: requestId, payload: { upload_id: source.id, source_mime_type: 'video/x-matroska', scale } }, 'POST', target.endsWith('/jobs/upscale') ? { Prefer: 'respond-async' } : {});
    assert.equal(response.status, 202, JSON.stringify(response.body)); return response.body.job;
  }
  async function terminal(url, timeoutMs = 150000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) { const value = await call(url, undefined, 'GET'); assert.equal(value.status, 200);
      if (['completed', 'failed', 'cancelled', 'quarantined'].includes(value.body.job.status)) return value.body.job; await delay(50); }
    throw new Error('Acceptance job did not terminate');
  }
  async function absent(name) { assert.equal((await harness.cli(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}'])).toString().trim(), ''); }
  const validSource = await upload(fixtures.valid);
  const happy = await terminal((await submit(validSource, 'happy-preferred', 2, '/v1/relay/jobs/upscale')).status_url);
  assert.equal(happy.status, 'completed'); assert.equal(happy.termination_confirmed, true);
  const legitimateOutput = (await call(happy.artifacts[0].url, undefined, 'GET')).bytes;
  assert.equal(sha(legitimateOutput), happy.artifacts[0].sha256);
  report.happy_preferred_dispatch = { status: happy.status, output_bytes: legitimateOutput.length, sha256: sha(legitimateOutput) };
  report.rejected_inputs = [];
  for (const [kind, bytes] of Object.entries({ malformed: Buffer.from('malformed-matroska'), truncated: fixtures.valid.subarray(0, 128),
    unsupported_video: fixtures.unsupported_video, unsupported_audio: fixtures.unsupported_audio, extra_video: fixtures.extra_video })) {
    const source = await upload(bytes), started = Date.now(), beforeGpu = gpuNames.length, accepted = await submit(source, kind), result = await terminal(accepted.status_url);
    const workerCli = children.find(child => child.operation === 'start' && child.name === gpuNames[beforeGpu]);
    assert.ok(workerCli?.closed); assert.equal(workerCli.code, 1, 'Actual worker must reject the input, beyond coordinator admission');
    assert.equal(result.status, 'failed', kind); assert.equal(result.termination_confirmed, true); assert.deepEqual(result.artifacts, []);
    assert.equal((await call(accepted.status_url + '/artifacts/result', undefined, 'GET')).status, 404);
    assert.equal((await call(source.url, undefined, 'DELETE')).status, 200);
    report.rejected_inputs.push({ kind, size_bytes: bytes.length, elapsed_ms: Date.now() - started, worker_cli_exit_code: workerCli.code, code: result.code, artifacts: 0, upload_deletable_after_exit: true });
    console.log('Rejected real input: ' + kind);
  }
  const oversizedSource = await upload(Buffer.alloc(MAX_INPUT_BYTES + 1));
  const beforeOversize = gpuNames.length;
  const oversized = await call('/v1/relay/jobs/render/upscale', { request_id: 'oversized', payload: { upload_id: oversizedSource.id, source_mime_type: 'video/x-matroska', scale: 2 } });
  assert.equal(oversized.status, 413); assert.equal(gpuNames.length, beforeOversize);
  assert.equal((await call(oversizedSource.url, undefined, 'DELETE')).status, 200);
  report.input_byte_bound = { bytes: MAX_INPUT_BYTES + 1, http_status: 413, gpu_containers_created: 0 };

  // Forge a valid H.264 result with the wrong scale after a real producer exits
  // zero. The separate verifier must reject it before artifact publication.
  forgedOutput = legitimateOutput;
  const beforeForgedGpu = gpuNames.length;
  const forged = await terminal((await submit(validSource, 'forged-result', 4)).status_url);
  const forgedProducer = children.find(child => child.operation === 'start' && child.name === gpuNames[beforeForgedGpu]);
  assert.ok(forgedProducer?.closed); assert.equal(forgedProducer.code, 0, 'Forged transport follows an actual successful CUDA producer');
  assert.equal(forgedTransportCount, 1); assert.equal(forged.status, 'failed'); assert.equal(forged.termination_confirmed, true); assert.deepEqual(forged.artifacts, []);
  report.forged_result = { injection: 'replace actual successful GPU stdout with prior valid wrong-scale H264 Matroska', producer_cli_exit_code: forgedProducer.code, status: forged.status, artifacts: 0, code: forged.code };
  const verifier = createUpscaleVideoSandbox(config), payload = { upload_id: validSource.id, source_mime_type: 'video/x-matroska', scale: 2 };
  const largeOutput = Readable.from((async function* () { const block = Buffer.alloc(1024 ** 2); for (let i = 0; i < 128; i++) yield block; yield Buffer.from([0]); })());
  const overVerified = await verifier.verifyVideo(payload, Readable.from([fixtures.valid]), largeOutput, undefined, fixtures.valid.length);
  assert.equal(overVerified.success, false); assert.equal(overVerified.termination_confirmed, true);
  report.verifier_output_byte_bound = { supplied_bytes: MAX_OUTPUT_BYTES + 1, success: false, termination_confirmed: true };
  console.log('Forged result and verifier output byte bound rejected');

  const longSource = await upload(fixtures.long), beforeCancel = gpuNames.length;
  const running = await submit(longSource, 'running-cancel', 4);
  const tileDeadline = Date.now() + 45000; let runningName;
  while (Date.now() < tileDeadline) { runningName = gpuNames[beforeCancel]; if (runningName && tileNames.has(runningName)) break; await delay(20); }
  assert.ok(runningName && tileNames.has(runningName), 'Actual CUDA tile completion was not observed');
  const daemon = JSON.parse((await harness.cli(['container', 'inspect', runningName])).toString())[0];
  assert.equal(daemon.State.Running, true);
  const policy = daemon.HostConfig;
  assert.equal(daemon.Config.User, '10001:10001'); assert.equal(policy.ReadonlyRootfs, true); assert.equal(policy.NetworkMode, 'none');
  assert.equal(policy.Privileged, false); assert.deepEqual(policy.CapDrop, ['ALL']); assert.ok(policy.SecurityOpt.includes('no-new-privileges=true'));
  assert.equal(policy.Memory, 3 * 1024 ** 3); assert.equal(policy.MemorySwap, 3 * 1024 ** 3); assert.equal(policy.NanoCpus, 2 * 1000000000); assert.equal(policy.PidsLimit, 64);
  assert.ok(!policy.Binds?.length); assert.ok(!daemon.Mounts.some(item => item.Type === 'bind'));
  const probe = JSON.parse((await harness.cli(['container', 'exec', runningName, '/usr/local/bin/python', '-c', String.raw`
import json, os, socket
result = {'uid': os.getuid()}
try:
    with open('/relay-readonly-probe', 'wb') as file: file.write(b'x')
    result['root_write_blocked'] = False
except OSError: result['root_write_blocked'] = True
try:
    socket.create_connection(('1.1.1.1', 443), timeout=1).close()
    result['external_tcp_blocked'] = False
except OSError: result['external_tcp_blocked'] = True
print(json.dumps(result))
`])).toString());
  assert.equal(probe.uid, 10001); assert.equal(probe.root_write_blocked, true); assert.equal(probe.external_tcp_blocked, true);
  const queued = await submit(longSource, 'queued-behind-cuda', 2);
  await delay(100);
  assert.equal((await call(queued.status_url, undefined, 'GET')).body.job.status, 'queued');
  assert.equal(gpuNames.length, beforeCancel + 1, 'GPU job starts are strictly serialized');
  assert.equal(jobManager.running.size, 1); assert.equal((await call(longSource.url, undefined, 'DELETE')).status, 409);
  assert.equal((await call(queued.status_url, undefined, 'DELETE')).body.job.status, 'cancelled');
  const cancelled = await call(running.status_url, undefined, 'DELETE'); assert.equal(cancelled.body.cancel_requested, true);
  const stopped = await terminal(running.status_url, 30000);
  assert.equal(stopped.status, 'cancelled'); assert.equal(stopped.termination_confirmed, true); assert.deepEqual(stopped.artifacts, []);
  await absent(runningName); assert.equal(jobManager.running.size, 0); assert.equal(jobManager.queue.length, 0);
  assert.equal((await call(longSource.url, undefined, 'DELETE')).status, 200);
  await harness.waitChildren();
  report.running_cuda_cancellation = { tile_progress_observed: true, daemon_running_before_delete: true,
    queued_gpu_did_not_start: true, upload_delete_while_running: 409, queued_cancelled: true,
    http_delete_cancel_requested: true, terminal_status: stopped.status, termination_confirmed: true,
    daemon_absence_independently_confirmed: true, all_cli_children_closed: children.every(child => child.closed),
    gpu_slots_after_exit: jobManager.running.size, queue_after_exit: jobManager.queue.length, upload_delete_after_exit: 200 };
  report.isolation_observed = { uid: probe.uid, readonly_root_write_probe: probe.root_write_blocked, external_tcp_probe_blocked: probe.external_tcp_blocked,
    network_mode: policy.NetworkMode, no_bind_mounts: true, capabilities_dropped: policy.CapDrop,
    no_new_privileges: true, memory_bytes: policy.Memory, memory_swap_bytes: policy.MemorySwap, nano_cpus: policy.NanoCpus,
    pids_limit: policy.PidsLimit, tmpfs: policy.Tmpfs, gpu_vram_quota: false,
    saturation_not_tested: ['RAM', 'CPU', 'PIDs', 'tmpfs', 'VRAM/OOM'] };
  console.log('HTTP DELETE after real CUDA tile progress: cleanup, pin and lane confirmed');

  const baseline = await budget();
  const ballast = await call('/v1/relay/render/uploads', { total_bytes: 1024 ** 3 - baseline.reserved_bytes - 1024 ** 2, chunk_bytes: 32 * 1024 ** 2, sha256: '0'.repeat(64) });
  assert.equal(ballast.status, 201);
  assert.equal((await budget()).reserved_bytes, 1024 ** 3 - 1024 ** 2);
  const beforeQuota = gpuNames.length, quota = await terminal((await submit(validSource, 'shared-budget-full')).status_url);
  assert.equal(quota.status, 'failed'); assert.equal(quota.code, 'upscale_artifact_quota'); assert.equal(quota.termination_confirmed, true); assert.equal(gpuNames.length, beforeQuota);
  assert.equal((await call('/v1/relay/render/uploads/' + ballast.body.upload.id, undefined, 'DELETE')).status, 200);
  assert.equal((await budget()).reserved_bytes, baseline.reserved_bytes);
  report.shared_budget_rejection = { configured_bytes: 1024 ** 3, reserved_before_rejection: 1024 ** 3 - 1024 ** 2, code: quota.code, gpu_containers_created: 0, reservation_removed_restores_baseline: true };
  assert.equal((await call(validSource.url, undefined, 'DELETE')).status, 200);
  report.claim_limits = ['Finite synthetic corpus only', 'No maximum-resolution/time acceptance', 'No OOM recovery or concurrent GPU tenants tested', 'No production flags enabled', 'Producer 128-MiB output saturation not exercised; verifier cap exercised'];
  report.state = 'passed';
}

(async () => {
  try { await main(); }
  catch (error) { failure = error; report.error = error.message; }
  finally {
    if (harness) {
      const errors = await cleanupAcceptance({ server, harness, root, report });
      if (errors.length) { report.state = 'failed'; failure ||= new Error(errors.join('; ')); }
    }
    report.cli_process_count = children.length; report.cli_processes_observed_closed = children.filter(child => child.closed).length;
    await fs.promises.writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  }
  if (failure) { console.error(failure); process.exitCode = 1; }
  else console.log('Upscale adversarial/cancellation acceptance passed; report: ' + reportPath);
})();

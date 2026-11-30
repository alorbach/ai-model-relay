'use strict';

// Isolated synthetic acceptance. Never imports the Relay server, changes saved
// settings, pulls images, mounts files or starts a host Python process.
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { createUpscaleImageSandbox, IMAGE_ID, WORKER_SHA256 } = require('../src/upscale-image-sandbox');
function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
  return (crc ^ 0xffffffff) >>> 0;
}
function png(width = 24, height = 20, channels = 3) {
  const chunk = (type, data) => {
    const label = Buffer.from(type), size = Buffer.alloc(4), checksum = Buffer.alloc(4);
    size.writeUInt32BE(data.length); checksum.writeUInt32BE(crc32(Buffer.concat([label, data])));
    return Buffer.concat([size, label, data, checksum]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = channels === 4 ? 6 : 2;
  const rows = Buffer.alloc(height * (width * channels + 1));
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) for (let c = 0; c < channels; c++) rows[y * (width * channels + 1) + 1 + x * channels + c] = (x * 17 + y * 13 + c * 59) % 256;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
function payload(scale, source = png()) {
  return { source_bytes: source, source_mime_type: 'image/png', model: `model-relay:local-upscale:realesrgan-x${scale}plus`, scale,
    crop_pixels: { left: 3, top: 2, right: 20, bottom: 16, width: 17, height: 14 }, target_print: { width: 30, height: 26 },
    output_print: { width: 17 * scale, height: 14 * scale }, output_policy: `retain_native_x${scale}` };
}
async function acceptance(dockerExecutable) {
  if (!path.isAbsolute(dockerExecutable)) throw new Error('absolute_docker_path_required');
  const host = process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
  const inventory = spawnSync(dockerExecutable, ['--host', host, 'container', 'ls', '--filter', 'name=relay-', '--format', '{{.Names}}'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (inventory.status !== 0 || inventory.stdout.trim()) throw new Error('existing_relay_container_or_inventory_unavailable');
  const inspected = spawnSync(dockerExecutable, ['--host', host, 'image', 'inspect', IMAGE_ID, '--format', '{{.Id}}'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (inspected.status !== 0 || inspected.stdout.trim() !== IMAGE_ID) throw new Error('pinned_image_unavailable');
  const report = { timestamp: new Date().toISOString(), image_id: IMAGE_ID, worker_sha256: WORKER_SHA256, relay_started: false, saved_settings_changed: false, cases: [] };
  for (const name of ['png-x2-crop', 'png-x4-crop', 'rgba-x2-rgb', 'corrupt-png', 'mime-mismatch', 'crop-outside-source', 'source-dimension-limit', 'no-gpu', 'cancel']) {
    const commands = [], controller = new AbortController(); let cancellation;
    const launch = (exe, argv, options) => {
      let effective = [...argv];
      if (name === 'no-gpu' && argv[3] === 'create') {
        const index = effective.indexOf('--gpus'); effective.splice(index, 2);
        effective.splice(effective.indexOf('--entrypoint'), 0, '--runtime', 'runc', '--env', 'NVIDIA_VISIBLE_DEVICES=void');
      }
      const command = { operation: argv[3], exit_code: null, signal: null };
      if (argv[3] === 'create') command.name = argv[argv.indexOf('--name') + 1];
      commands.push(command);
      const child = spawn(exe, effective, options);
      if (argv[3] === 'start') {
        let diagnostic = '';
        child.stderr.on('data', block => { if (diagnostic.length < 8192) diagnostic += block.toString(); });
        child.once('close', () => {
          command.failure_classes = diagnostic.split(/\r?\n/).flatMap(line => {
            try { const item = JSON.parse(line); return item.state === 'failed_closed' && /^[A-Za-z]+$/.test(item.error_class) ? [item.error_class] : []; } catch { return []; }
          });
        });
      }
      child.once('close', (code, signal) => { command.exit_code = code; command.signal = signal; });
      if (name === 'cancel' && argv[3] === 'start') cancellation = setTimeout(() => controller.abort(), 200);
      return child;
    };
    const sandbox = createUpscaleImageSandbox({ enabled: true, dockerExecutable, imageId: IMAGE_ID, spawn: launch, timeoutMs: 120000 });
    const request = payload(name === 'png-x4-crop' ? 4 : 2, name === 'rgba-x2-rgb' ? png(24, 20, 4) : png());
    if (name === 'corrupt-png') request.source_bytes = request.source_bytes.subarray(0, request.source_bytes.length - 18);
    if (name === 'mime-mismatch') request.source_mime_type = 'image/jpeg';
    if (name === 'crop-outside-source') request.crop_pixels = { left: 100, top: 100, right: 117, bottom: 114, width: 17, height: 14 };
    if (name === 'source-dimension-limit') request.source_bytes = png(8193, 20);
    const begin = Date.now(), result = await sandbox.run(request, { signal: controller.signal, jobId: `synthetic-${name}` }); clearTimeout(cancellation);
    const expectedSuccess = ['png-x2-crop', 'png-x4-crop', 'rgba-x2-rgb'].includes(name);
    const passed = result.success === expectedSuccess && result.termination_confirmed === true && !sandbox.availability().quarantined && (result.success || !result.artifact) &&
      (name !== 'no-gpu' || commands.some(command => command.failure_classes?.includes('CudaRequiredError'))) &&
      (name !== 'cancel' || result.code === 'local_upscale_cancelled');
    report.cases.push({ name, state: passed ? 'passed' : 'failed', duration_ms: Date.now() - begin, success: result.success,
      code: result.code || null, termination_confirmed: result.termination_confirmed, commands,
      ...(result.success ? { output: result.response.output, provenance: result.response.provenance, artifact_sha256: crypto.createHash('sha256').update(result.artifact.bytes).digest('hex') } : {}) });
    console.error(`${name}: ${passed ? 'passed' : 'FAILED'} (${Date.now() - begin}ms)`);
    if (!passed) break;
  }
  report.state = report.cases.length === 9 && report.cases.every(item => item.state === 'passed') ? 'passed' : 'failed';
  return report;
}
if (require.main === module) {
  const [dockerExecutable, output] = process.argv.slice(2);
  acceptance(dockerExecutable || '').then(report => {
    const json = JSON.stringify(report, null, 2) + '\n';
    if (output) fs.writeFileSync(output, json);
    console.log(json); if (report.state !== 'passed') process.exitCode = 1;
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { acceptance, png, payload };

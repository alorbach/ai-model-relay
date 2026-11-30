'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { createUpscaleImageSandbox, IMAGE_ID, WORKER_SHA256 } = require('../src/upscale-image-sandbox');
const { harness } = require('../test/upscale-image-routes.test');
const { payload } = require('./upscale-image-acceptance');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
// Fixed synthetic fixture generation, no host image decoder and no user data.
const FIXTURES = String.raw`
from PIL import Image
import base64, io, json
image = Image.new('RGB', (24, 20))
image.putdata([((x*17+y*13)%256, (x*7+y*23)%256, (x*11+y*3)%256) for y in range(20) for x in range(24)])
result = {}
for kind in ('PNG', 'JPEG', 'WEBP'):
    stream = io.BytesIO()
    image.save(stream, kind)
    result[kind] = base64.b64encode(stream.getvalue()).decode('ascii')
print(json.dumps(result))
`;
function fixtures(dockerExecutable, host) {
  const name = `relay-upscale-image-fixtures-${crypto.randomUUID()}`, commands = [];
  const cli = args => {
    const value = spawnSync(dockerExecutable, ['--host', host, 'container', ...args], { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024 });
    commands.push({ operation: args[0], exit_code: value.status, signal: value.signal, error: value.error?.code || null });
    return value;
  };
  let result, cleanup = false;
  try {
    const created = cli(['create', '--interactive', '--name', name, '--pull', 'never', '--runtime', 'runc', '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--cpus', '1', '--memory', '256m', '--memory-swap', '256m', '--pids-limit', '32', '--log-driver', 'none', '--env', 'NVIDIA_VISIBLE_DEVICES=void', '--entrypoint', '/usr/local/bin/python', IMAGE_ID, '-c', FIXTURES]);
    if (created.status !== 0) throw new Error('fixture_create_failed');
    const execution = cli(['start', '--attach', name]); if (execution.status !== 0) throw new Error('fixture_execution_failed');
    const state = cli(['inspect', '--format', '{{json .State}}', name]);
    const metadata = JSON.parse(state.stdout); if (state.status !== 0 || metadata.Running || metadata.ExitCode || metadata.OOMKilled) throw new Error('fixture_exit_unconfirmed');
    result = JSON.parse(execution.stdout);
  } finally {
    cli(['rm', '--force', name]);
    const absent = cli(['ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}']);
    cleanup = absent.status === 0 && !absent.stdout.trim() && commands.every(command => !command.error && (Number.isInteger(command.exit_code) || command.signal));
    if (!cleanup) throw new Error('fixture_cleanup_unconfirmed');
  }
  return { data: result, commands, termination_confirmed: cleanup };
}
async function acceptance(dockerExecutable) {
  if (!path.isAbsolute(dockerExecutable)) throw new Error('absolute_docker_path_required');
  const host = process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
  const existing = spawnSync(dockerExecutable, ['--host', host, 'container', 'ls', '--filter', 'name=relay-', '--format', '{{.Names}}'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (existing.status !== 0 || existing.stdout.trim()) throw new Error('existing_relay_container_or_inventory_unavailable');
  const generated = fixtures(dockerExecutable, host), commands = [];
  const spawnTracked = (exe, argv, options) => {
    const command = { operation: argv[3], exit_code: null, signal: null };
    if (argv[3] === 'create') command.name = argv[argv.indexOf('--name') + 1]; commands.push(command);
    const child = spawn(exe, argv, options); child.once('close', (code, signal) => { command.exit_code = code; command.signal = signal; }); return child;
  };
  const sandbox = createUpscaleImageSandbox({ enabled: true, dockerExecutable, imageId: IMAGE_ID, timeoutMs: 120000, spawn: spawnTracked });
  const h = await harness(sandbox);
  const report = { timestamp: new Date().toISOString(), image_id: IMAGE_ID, worker_sha256: WORKER_SHA256,
    real_relay_started: false, production_settings_changed: false, isolated_http_server: true,
    signed_header_contract: 'opaque job-token/request-hash round-trip; same contract as existing synchronous endpoint, no new cryptographic signature verification',
    synthetic_fixture_generation: { commands: generated.commands, termination_confirmed: generated.termination_confirmed }, cases: [] };
  try {
    for (const [format, scale] of [['PNG', 2], ['PNG', 4], ['JPEG', 2], ['JPEG', 4], ['WEBP', 2], ['WEBP', 4]]) {
      const id = `http-${format.toLowerCase()}-x${scale}`, start = Date.now();
      const request = { ...payload(scale, Buffer.from(generated.data[format], 'base64')), source_mime_type: `image/${format === 'JPEG' ? 'jpeg' : format.toLowerCase()}` };
      request.source_checksum = crypto.createHash('sha256').update(request.source_bytes).digest('hex');
      const response = await h.signed(id, request);
      const downloaded = response.status === 200 ? await h.call(response.body.artifact_url, undefined, { method: 'GET' }) : null;
      const denied = response.status === 200 ? await h.call(response.body.artifact_url, undefined, { method: 'GET', token: 'other' }) : null;
      const hash = downloaded?.status === 200 ? crypto.createHash('sha256').update(downloaded.body).digest('hex') : '';
      const passed = response.status === 200 && response.body.termination_confirmed === true && response.body.response.output.width === 17 * scale && response.body.response.output.height === 14 * scale &&
        response.body.gateway_completion.job_token === 'signed-job-token' && response.body.gateway_completion.request_hash === 'signed-request-hash' &&
        response.body.response.output.checksum === hash && downloaded.status === 200 && denied.status === 404 && !h.jobManager.artifactByRequestId(id, 'https://images.example');
      report.cases.push({ name: id, state: passed ? 'passed' : 'failed', duration_ms: Date.now() - start, http_status: response.status,
        artifact_status: downloaded?.status, different_token_artifact_status: denied?.status, artifact_sha256: hash,
        output: response.body.response?.output, provenance: response.body.response?.provenance, termination_confirmed: response.body.termination_confirmed });
      console.error(`${id}: ${passed ? 'passed' : 'FAILED'}`); if (!passed) break;
    }
    if (report.cases.every(item => item.state === 'passed')) {
      const before = commands.filter(item => item.operation === 'start').length;
      const pending = h.signed('http-cancel');
      for (let count = 0; count < 200 && commands.filter(item => item.operation === 'start').length === before; count++) await delay(5);
      const foreign = await h.call('/v1/relay/jobs/upscale/cancel', { request_id: 'http-cancel' }, { token: 'other' });
      const cancel = await h.call('/v1/relay/jobs/upscale/cancel', { request_id: 'http-cancel' });
      const completed = await pending;
      const artifact = await h.call('/v1/relay/jobs/http-cancel/artifact', undefined, { method: 'GET' });
      report.cases.push({ name: 'http-cancel', state: foreign.status === 404 && cancel.status === 200 && completed.status === 409 && completed.body.termination_confirmed === true && artifact.status === 404 ? 'passed' : 'failed',
        foreign_cancel_status: foreign.status, cancel_status: cancel.status, completion_status: completed.status, artifact_status: artifact.status, termination_confirmed: completed.body.termination_confirmed });
    }
  } finally { await h.close(); }
  report.commands = commands;
  report.state = report.cases.length === 7 && report.cases.every(item => item.state === 'passed') && commands.every(command => Number.isInteger(command.exit_code) || command.signal) ? 'passed' : 'failed';
  return report;
}
if (require.main === module) {
  acceptance(process.argv[2] || '').then(report => { const output = JSON.stringify(report, null, 2) + '\n'; if (process.argv[3]) fs.writeFileSync(process.argv[3], output); console.log(output); if (report.state !== 'passed') process.exitCode = 1; }).catch(error => { console.error(error); process.exitCode = 1; });
}
module.exports = { acceptance };

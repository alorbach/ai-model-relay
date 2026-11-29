'use strict';
// One-off operator test. No relay imports or settings changes; real Docker only.
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const { spawn, execFileSync } = require('child_process');
const { Readable } = require('stream');
const { createAsrSandbox } = require('./src/asr-sandbox');
const docker = 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe';
const image = process.argv[2];
assert.match(image || '', /^sha256:[a-f0-9]{64}$/);
const source = fs.readFileSync(path.join(__dirname, 'asr-provision-smoke.wav'));
function pcm(data) {
  assert.equal(data.toString('ascii', 0, 4), 'RIFF');
  assert.equal(data.toString('ascii', 8, 12), 'WAVE');
  for (let offset = 12; offset + 8 <= data.length;) {
    const name = data.toString('ascii', offset, offset + 4), size = data.readUInt32LE(offset + 4);
    if (name === 'fmt ') {
      assert.equal(data.readUInt16LE(offset + 8), 1);
      assert.equal(data.readUInt16LE(offset + 10), 1);
      assert.equal(data.readUInt32LE(offset + 12), 16000);
      assert.equal(data.readUInt16LE(offset + 22), 16);
    }
    if (name === 'data') return data.subarray(offset + 8, offset + 8 + size);
    offset += 8 + size + (size % 2);
  }
  throw Error('WAV data missing');
}
function wav(samples) {
  const header = Buffer.alloc(44);
  header.write('RIFF'); header.writeUInt32LE(36 + samples.length, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24); header.writeUInt32LE(32000, 28); header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}
const samples = pcm(source);
const input = wav(samples);
function cli(args) { return execFileSync(docker, ['--host', 'npipe:////./pipe/dockerDesktopLinuxEngine', ...args], { encoding: 'utf8', windowsHide: true }).trim(); }
async function main() {
  const report = { timestamp: new Date().toISOString(), image, input_seconds: samples.length / 32000, synthesis_voice: 'Microsoft Zira Desktop (en-US)', reference_text: 'This is a short test. Speech is recognized safely inside a sandbox.' };
  const names = [], specifications = [], children = [], closures = [];
  const startChild = (exe, args, options) => {
    const child = spawn(exe, args, options);
    children.push(child);
    closures.push(new Promise(resolve => { child.once('close', resolve); child.once('error', resolve); }));
    return child;
  };
  const sandbox = createAsrSandbox({ enabled: true, dockerExecutable: docker, imageId: image, timeoutMs: 120000,
    spawn(exe, args, options) {
      if (args[2] === 'container' && args[3] === 'create') {
        names.push(args[args.indexOf('--name') + 1]); specifications.push(args.slice(2));
      }
      return startChild(exe, args, options);
    } });
  const start = Date.now();
  const result = await sandbox.run({ language: 'en' }, {}, Readable.from([input]));
  report.inference = { elapsed_ms: Date.now() - start, ...result };
  const normalizeText = value => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  report.exact_normalized_reference_match = typeof result.text === 'string' && normalizeText(result.text) === normalizeText(report.reference_text);
  report.inference_container_removed = cli(['container', 'ls', '--all', '--filter', `name=^/${names[0]}$`, '--format', '{{.ID}}']) === '';
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.backend, 'cuda'); assert.ok(result.words.length); assert.ok(result.segments.length); assert.ok(result.srt.length);
  assert.equal(report.inference_container_removed, true);
  assert.equal(report.exact_normalized_reference_match, true, 'Transcript differs from the normalized reference');
  const repeated = Buffer.alloc(32000 * 480);
  for (let offset = 0; offset < repeated.length; offset += samples.length) samples.copy(repeated, offset);
  const controller = new AbortController();
  let cancelTimer, cancelledName;
  const cancelSandbox = createAsrSandbox({ enabled: true, dockerExecutable: docker, imageId: image, timeoutMs: 120000,
    spawn(exe, args, options) {
      if (args[2] === 'container' && args[3] === 'create') cancelledName = args[args.indexOf('--name') + 1];
      if (args[2] === 'container' && args[3] === 'start') {
        cancelTimer = setTimeout(() => {
          try { report.state_at_abort = JSON.parse(cli(['container', 'inspect', '--format', '{{json .State}}', cancelledName])); }
          catch { report.state_at_abort = null; }
          controller.abort();
        }, 2000);
      }
      return startChild(exe, args, options);
    } });
  const cancelStart = Date.now();
  try { report.cancel = { ...await cancelSandbox.run({ language: 'en' }, { signal: controller.signal }, Readable.from([wav(repeated)])), elapsed_ms: Date.now() - cancelStart }; }
  finally { clearTimeout(cancelTimer); }
  report.cancel_container_removed = cli(['container', 'ls', '--all', '--filter', `name=^/${cancelledName}$`, '--format', '{{.ID}}']) === '';
  let closeTimer;
  try { await Promise.race([Promise.all(closures), new Promise((_, reject) => { closeTimer = setTimeout(() => reject(Error('Docker CLI close timeout')), 5000); })]); }
  finally { clearTimeout(closeTimer); }
  report.docker_cli_children = children.map(child => ({ exit_code: child.exitCode, signal_code: child.signalCode }));
  report.all_docker_cli_children_exited = children.every(child => child.exitCode !== null || child.signalCode !== null);
  report.create_specification = specifications[0];
  fs.writeFileSync(path.join(__dirname, 'asr-provision-smoke-result.json'), JSON.stringify(report, null, 2) + '\n');
  assert.equal(report.state_at_abort?.Running, true);
  assert.equal(report.cancel.success, false);
  assert.equal(report.cancel.code, 'asr_cancelled');
  assert.equal(report.cancel.termination_confirmed, true);
  assert.equal(report.cancel_container_removed, true);
  assert.equal(report.all_docker_cli_children_exited, true);
  console.log(JSON.stringify(report, null, 2));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });

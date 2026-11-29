'use strict';
// Explicit operator-only smoke; never changes relay settings or published files.
const assert = require('assert');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable, Writable } = require('stream');
const { createEncodeSandbox } = require('../src/render-encode-sandbox');
async function fixture(dockerExecutable, imageId, options = {}) {
  const spawnProcess = options.spawn || spawn;
  const name = `relay-encode-fixture-${crypto.randomUUID()}`;
  const host = process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
  const cli = (args, duration) => new Promise(resolve => {
    let child, timer, stopTimer, stopping = false, done = false, size = 0;
    const chunks = [];
    const finish = (ok, confirmed = true) => {
      if (done) return; done = true; clearTimeout(timer); clearTimeout(stopTimer);
      resolve({ ok, stdout: Buffer.concat(chunks), termination_confirmed: confirmed });
    };
    const stop = () => {
      if (done || stopping) return; stopping = true; clearTimeout(timer);
      if (!child) { finish(false); return; }
      // kill() only requests termination. A late run CLI could still create its
      // container after an early daemon inventory, so require bounded close.
      stopTimer = setTimeout(() => finish(false, false), options.stopGraceMs ?? 1000);
      try { child.kill('SIGKILL'); } catch {}
      child.stdout.destroy(); child.stderr.destroy();
    };
    try {
      child = spawnProcess(dockerExecutable, ['--host', host, ...args], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', chunk => { size += chunk.length; if (size > 1024 ** 2) stop(); else chunks.push(Buffer.from(chunk)); });
      child.stderr.on('data', () => {});
      child.once('error', stop); child.once('close', code => finish(code === 0 && !stopping));
      timer = setTimeout(stop, duration);
    } catch { stop(); }
  });
  const run = await cli(['run', '--rm', '--name', name, '--pull', 'never', '--runtime', 'runc', '--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--memory', '512m', '--memory-swap', '512m', '--cpus', '2', '--pids-limit', '64', '--env', 'NVIDIA_VISIBLE_DEVICES=void', '--entrypoint', '/usr/bin/ffmpeg', imageId, '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=256x256:rate=30:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'], options.timeoutMs ?? 30000);
  // --rm and killing the attach CLI do not establish daemon-side termination.
  const removed = await cli(['container', 'rm', '--force', name], options.cleanupTimeoutMs ?? 10000);
  let cliTerminationConfirmed = run.termination_confirmed && removed.termination_confirmed;
  let absent = removed.ok && removed.stdout.toString().trim() === name;
  if (!absent) {
    const inventory = await cli(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}'], options.cleanupTimeoutMs ?? 10000);
    cliTerminationConfirmed = cliTerminationConfirmed && inventory.termination_confirmed;
    absent = inventory.ok && inventory.stdout.toString().trim() === '';
  }
  if (!absent || !cliTerminationConfirmed) throw new Error(`Fixture cleanup unconfirmed; operator recovery required for ${name}`);
  if (!run.ok || !run.stdout.length) throw new Error('Isolated fixture creation failed after confirmed daemon cleanup');
  return run.stdout;
}
async function main() {
  const [dockerExecutable, imageId] = process.argv.slice(2);
  if (!dockerExecutable || !/^sha256:[a-f0-9]{64}$/.test(imageId || '')) throw new Error('Usage: node scripts/encode-sandbox-smoke.js ABSOLUTE_DOCKER_PATH sha256:IMAGE_ID');
  const bytes = await fixture(dockerExecutable, imageId);
  const runner = createEncodeSandbox({ dockerExecutable, imageId, timeoutMs: 120000 });
  const settings = { upload_id: crypto.randomUUID(), source_mime_type: 'video/mp4', width: 256, duration_seconds: 1, preset: 'h264-nvenc' };
  assert.strictEqual((await runner.verifyVideo(settings, Readable.from([bytes]))).success, true, 'Real CPU verifier accepts valid MP4');
  const corrupt = Buffer.from(bytes);
  for (let offset = 0; offset + 8 < corrupt.length;) {
    const size = corrupt.readUInt32BE(offset);
    if (size < 8) throw new Error('Unexpected smoke fixture box');
    if (corrupt.toString('ascii', offset + 4, offset + 8) === 'mdat') corrupt.fill(0, offset + 8, Math.min(offset + size, corrupt.length));
    offset += size;
  }
  for (const invalid of [bytes.subarray(0, bytes.length - 7), Buffer.from('not mp4'), Buffer.concat([bytes, Buffer.from('junk')]), corrupt]) assert.strictEqual((await runner.verifyVideo(settings, Readable.from([invalid]))).success, false, 'Real verifier rejects invalid MP4');
  for (const mismatch of [{ ...settings, preset: 'hevc-nvenc' }, { ...settings, width: 64 }, { ...settings, duration_seconds: 0.1 }]) assert.strictEqual((await runner.verifyVideo(mismatch, Readable.from([bytes]))).success, false, 'Verifier rejects settings mismatch');
  for (const preset of ['h264-nvenc', 'hevc-nvenc']) {
    settings.preset = preset;
    const chunks = [];
    const output = new Writable({ write(chunk, enc, cb) { chunks.push(Buffer.from(chunk)); cb(); } });
    const result = await runner.runStream(settings, {}, Readable.from([bytes]), output);
    assert.strictEqual(result.success, true, `Real ${preset} encode`);
    output.end();
    const verified = await runner.verifyVideo(settings, Readable.from([Buffer.concat(chunks)]));
    assert.strictEqual(verified.success, true, `Independent full decode of ${preset}`);
    console.log(`${preset}: real isolated encode + CPU verification passed (${result.size_bytes} bytes)`);
  }
  console.log('Valid/invalid MP4 verification and both NVENC smoke tests passed.');
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { fixture };

'use strict';

// Real hardware acceptance only. Never changes Relay configuration or enables
// its public runner. Every project/source in this test is an owned fixture.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable, Writable } = require('stream');
const { createRemotionSandbox } = require('../src/render-remotion-sandbox');
const { tar, zip, daemonMutationUncertain } = require('./remotion-registry-network-acceptance');
const ROOT = path.resolve(__dirname, '..');
const DOCKER = process.env.RELAY_TEST_DOCKER || 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe';
const BASE = 'docker.io/library/node@sha256:e0e989b967dacc279681ed81774b2ce9eeebbb0efb8e0c427573235bebf1eda1';
const PREFIX = 'relay-remotion-gpu-acceptance-' + crypto.randomUUID();
const TAG = PREFIX + ':latest';
const CONFIG = path.join(os.tmpdir(), PREFIX + '-docker-config');
const report = { started_at: new Date().toISOString(), base_image: BASE, gate: 'closed', commands: [], results: {}, cleanup: {} };
const live = new Set(), containers = new Set();
let ownedTag = false;

function trackedSpawn(executable, args, options) {
  const actual = ['--config', CONFIG, ...args];
  const command = { args, close_confirmed: false, exit_code: null };
  report.commands.push(command);
  const stripped = args.slice(2);
  if (stripped[0] === 'container' && stripped[1] === 'create') {
    const index = stripped.indexOf('--name');
    if (index >= 0) containers.add(stripped[index + 1]);
  }
  const child = spawn(executable, actual, options);
  live.add(child);
  const kill = child.kill.bind(child);
  child.kill = (...values) => {
    command.termination_requested = true;
    command.daemon_mutation_uncertain = daemonMutationUncertain(stripped, 'termination_requested', command.close_confirmed);
    return kill(...values);
  };
  let errorBytes = 0;
  child.stderr?.on('data', chunk => { errorBytes += chunk.length; if (errorBytes <= 16384) command.stderr = (command.stderr || '') + chunk.toString(); });
  child.once('close', code => { command.close_confirmed = true; command.exit_code = code; live.delete(child); });
  return child;
}
function docker(args, { input, duration = 30000, limit = 2 * 1024 ** 2 } = {}) {
  return new Promise(resolve => {
    let child, timer, killTimer, closed = false, reason = '', bytes = 0;
    const chunks = [];
    const finish = () => {
      clearTimeout(timer); clearTimeout(killTimer);
      const command = child?.acceptanceCommand;
      if (command) { command.reason = reason || undefined; command.daemon_mutation_uncertain = daemonMutationUncertain(args, reason, closed); }
      resolve({ ok: closed && child.exitCode === 0 && !reason, stdout: Buffer.concat(chunks), reason });
    };
    const stop = why => {
      reason ||= why;
      try { child?.kill('SIGKILL'); } catch {}
      if (!killTimer) killTimer = setTimeout(finish, 2000);
    };
    try {
      child = trackedSpawn(DOCKER, ['--host', 'npipe:////./pipe/dockerDesktopLinuxEngine', ...args], {
        shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: os.tmpdir(), TMP: os.tmpdir(), DOCKER_CONFIG: CONFIG },
      });
      child.acceptanceCommand = report.commands.at(-1);
      child.once('close', () => { closed = true; finish(); });
      child.once('error', () => stop('spawn_error'));
      child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > limit) stop('output_limit'); else chunks.push(Buffer.from(chunk)); });
      child.stdin.on('error', () => {}); child.stdin.end(input);
      timer = setTimeout(() => stop('timeout'), duration);
    } catch { reason = 'spawn_error'; finish(); }
  });
}
async function run(args, options) {
  const result = await docker(args, options);
  if (!result.ok) throw new Error('docker-command-failed:' + args.slice(0, 2).join('-'));
  return result.stdout;
}
function sandboxArgs(name, image, gpu = true) {
  return ['container', 'create', '--interactive', '--name', name, '--pull', 'never', '--network', 'none', '--read-only', '--user', '10001:10001',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', ...(gpu ? ['--gpus', 'device=0'] : []), '--cpus', '2', '--memory', '5g',
    '--memory-swap', '5g', '--pids-limit', '256', '--shm-size', '128m', '--ulimit', 'core=0', '--ulimit', 'fsize=1073741824:1073741824',
    '--log-driver', 'none', '--tmpfs', '/tmp:rw,nosuid,nodev,size=4g,mode=1777', '--entrypoint', '/usr/local/bin/node', image, '-e', 'setInterval(()=>{},1000)'];
}
function validVideo(value) {
  const video = Array.isArray(value?.streams) ? value.streams.filter(item => item && item.codec_type === 'video') : [];
  return video.length === 1 && video[0].codec_name === 'h264' && video[0].width === 128 && video[0].height === 128 &&
    video[0].pix_fmt === 'yuv420p' && video[0].r_frame_rate === '30/1' && Number(video[0].nb_read_frames) === 30 &&
    Math.abs(Number(value.format?.duration) - 1) < 0.05;
}
function softwareRejected(diagnostics) {
  return Array.isArray(diagnostics) && diagnostics.some(row => row?.mode === 'swangle' &&
    /swiftshader|llvmpipe/i.test(row.gpu?.auxAttributes?.glRenderer || '') &&
    row.hardware_guard_accepted === false && row.hardware_guard_error === 'hardware-webgl-required');
}
function hardwareAccepted(value) {
  return !!value && !value.failure && value.results?.hardware_probe?.success === true &&
    value.results.render?.success === true && value.results.independent_output_verified === true &&
    value.results.software_fallback_rejection_verified === true && value.cleanup?.containers_absent === true &&
    value.cleanup.cli_processes_closed === true && value.cleanup.daemon_mutations_confirmed === true &&
    value.cleanup.owned_image_tag_removed === true;
}

async function main() {
  try {
    report.runtime = JSON.parse((await run(['version', '--format', '{{json .}}'])).toString());
    const names = ['package.json', 'package-lock.json', 'bootstrap.py', 'project_zip.py', 'installed_project.py', 'render.cjs', 'gpu.cjs'];
    const context = Object.fromEntries(names.map(name => [name, fs.readFileSync(path.join(ROOT, 'sandbox/remotion', name))]));
    let dockerfile = fs.readFileSync(path.join(ROOT, 'sandbox/remotion/Dockerfile'), 'utf8');
    if (!dockerfile.includes('FROM node:24-bookworm-slim')) throw new Error('unexpected-development-base-image');
    dockerfile = dockerfile.replace('FROM node:24-bookworm-slim', 'ARG NODE_IMAGE\nFROM ${NODE_IMAGE}')
      .replace('chromium python3 ca-certificates libgl1 libegl1', 'chromium python3 ffmpeg ca-certificates libgl1 libegl1');
    context.Dockerfile = dockerfile;
    report.source_sha256 = Object.fromEntries(Object.entries(context).map(([name, value]) => [name, crypto.createHash('sha256').update(value).digest('hex')]));
    report.test_image_changes = ['Digest-pinned official Node base', 'Add FFmpeg only for separate offline output verification'];
    const prior = await run(['image', 'ls', '--filter', `reference=${TAG}`, '--format', '{{.Repository}}:{{.Tag}}']);
    if (prior.toString().trim()) throw new Error('test-image-tag-already-exists');
    ownedTag = true;
    console.log('Building pinned Remotion/Chromium acceptance image');
    await run(['build', '--quiet', '--build-arg', 'NODE_IMAGE=' + BASE, '--tag', TAG, '-'], { input: tar(context), duration: 600000, limit: 4 * 1024 ** 2 });
    const image = (await run(['image', 'inspect', '--format', '{{.Id}}', TAG])).toString().trim();
    report.image_id = image;
    const diagnostic = PREFIX + '-diagnostic';
    await run(sandboxArgs(diagnostic, image));
    await run(['container', 'start', diagnostic]);
    const inspection = JSON.parse((await run(['container', 'inspect', diagnostic])).toString())[0];
    report.sandbox = { image: inspection.Image, network_mode: inspection.HostConfig.NetworkMode, networks: Object.keys(inspection.NetworkSettings.Networks),
      privileged: inspection.HostConfig.Privileged, cap_drop: inspection.HostConfig.CapDrop, mounts: inspection.Mounts.map(item => ({ type: item.Type, destination: item.Destination })),
      read_only: inspection.HostConfig.ReadonlyRootfs, user: inspection.Config.User, gpu_requests: inspection.HostConfig.DeviceRequests };
    report.browser_version = (await run(['container', 'exec', diagnostic, '/usr/bin/chromium', '--version'])).toString().trim();
    const nvidia = await docker(['container', 'exec', diagnostic, 'nvidia-smi', '--query-gpu=name,driver_version', '--format=csv,noheader']);
    report.nvidia = { available: nvidia.ok, value: nvidia.stdout.toString().trim() };
    const runner = createRemotionSandbox({ enabled: true, dockerExecutable: DOCKER, imageId: image,
      timeoutMs: 180000, spawn: trackedSpawn, streamDrainMs: 3000, stopGraceMs: 3000 });
    console.log('Running exact hardware-only GPU probe');
    report.results.hardware_probe = await runner.probeGpu();
    const settings = { upload_id: crypto.randomUUID(), composition_id: 'HardwareTest', props: {}, codec: 'h264', concurrency: 1, width: 128, height: 128, fps: 30, frames: 30 };
    const source = `import React,{useLayoutEffect,useRef} from 'react';import {Composition,registerRoot,useCurrentFrame} from 'remotion';
      const Scene=()=>{const frame=useCurrentFrame();const canvas=useRef<HTMLCanvasElement>(null);useLayoutEffect(()=>{const gl=canvas.current?.getContext('webgl2',{failIfMajorPerformanceCaveat:true});if(!gl)throw new Error('fixture-webgl2-required');gl.clearColor(frame/29,0.25,0.75,1);gl.clear(gl.COLOR_BUFFER_BIT);gl.finish()},[frame]);return <canvas ref={canvas} width={128} height={128}/>};
      registerRoot(()=> <Composition id="HardwareTest" component={Scene} durationInFrames={30} fps={30} width={128} height={128}/>);`;
    const project = zip({ 'package.json': context['package.json'].toString(), 'package-lock.json': context['package-lock.json'].toString(), 'src/index.tsx': source });
    const media = []; let total = 0;
    const output = new Writable({ write(chunk, encoding, next) { total += chunk.length; if (total > 16 * 1024 ** 2) return next(new Error('fixture-output-limit')); media.push(Buffer.from(chunk)); next(); } });
    console.log('Attempting 30-frame/1-second WebGL composition');
    report.fixture = { width: 128, height: 128, fps: 30, frames: 30, duration_seconds: 1, project_sha256: crypto.createHash('sha256').update(project).digest('hex') };
    report.results.render = await runner.runOfflineDevelopmentStream(settings, {}, Readable.from([project]), output);
    report.results.output_bytes = total;
    report.results.runner_availability = runner.availability();
    output.destroy();
    console.log('Collecting explicit ANGLE and software-rejection diagnostics');
    const browserDiagnostic = `const {openBrowser}=require('/opt/relay/node_modules/@remotion/renderer');const gpu=require('/opt/relay/gpu.cjs');
      (async()=>{const out=[];for(const mode of ['angle-egl','angle','swangle']){let browser;const row={mode};try{browser=await openBrowser('chrome',{browserExecutable:gpu.CHROMIUM,chromeMode:'chrome-for-testing',logLevel:'error',chromiumOptions:{...gpu.chromiumOptions,gl:mode}});
        const info=await browser.connection.send('SystemInfo.getInfo');const data=info.value?.gpu;row.gpu=data?{devices:data.devices,featureStatus:data.featureStatus,auxAttributes:data.auxAttributes}:info;
        try{const command=await browser.connection.send('Browser.getBrowserCommandLine');row.browser_flags=(command.value?.arguments||[]).filter(v=>/^--(?:use-|enable-unsafe-swiftshader|disable-software-rasterizer)/.test(v))}catch(e){row.flags_error=e.message}
        try{row.hardware=await gpu.verifyBrowser(browser);row.hardware_guard_accepted=true}catch(e){row.hardware_guard_accepted=false;row.hardware_guard_error=e.message}
      }catch(e){row.error=e.message?.slice(0,4000)}finally{if(browser)await browser.close({silent:true})}out.push(row)}console.log(JSON.stringify(out))})().catch(e=>{console.error(e.message);process.exit(1)});`;
    const diagnosticResult = await run(['container', 'exec', '--interactive', diagnostic, '/usr/local/bin/node'], { input: browserDiagnostic, duration: 180000 });
    report.results.browser_diagnostics = JSON.parse(diagnosticResult.toString());
    if (report.results.render.success && total > 0) {
      const verifier = PREFIX + '-verifier';
      await run(sandboxArgs(verifier, image, false)); await run(['container', 'start', verifier]);
      const verify = `import sys,json,subprocess;from pathlib import Path;p=Path('/tmp/result.mp4');p.write_bytes(sys.stdin.buffer.read(16777217));r=subprocess.run(['/usr/bin/ffprobe','-v','error','-count_frames','-show_streams','-show_format','-of','json',str(p)],capture_output=True,check=True);subprocess.run(['/usr/bin/ffmpeg','-v','error','-xerror','-i',str(p),'-f','null','-'],check=True,stdout=subprocess.DEVNULL);print(r.stdout.decode())`;
      report.results.independent_output = JSON.parse((await run(['container', 'exec', '--interactive', verifier, '/usr/bin/python3', '-c', verify], { input: Buffer.concat(media), duration: 60000 })).toString());
      report.results.independent_output_verified = validVideo(report.results.independent_output);
      if (report.results.independent_output_verified) {
        const destination = path.join(ROOT, 'docs/remotion-gpu-acceptance.mp4');
        fs.writeFileSync(destination, Buffer.concat(media)); report.output_file = destination;
      }
    } else {
      report.results.independent_output_verified = false;
      report.results.independent_output_status = 'not_run_no_render_artifact';
    }
  } catch (error) { report.failure = error.message; }
  finally {
    console.log('Removing exact test containers and own image tag');
    for (const name of containers) await docker(['container', 'rm', '--force', name]);
    const inventory = await docker(['container', 'ls', '--all', '--format', '{{.Names}}']);
    const names = inventory.stdout.toString().trim().split(/\r?\n/);
    let imageCleanup = !ownedTag;
    if (ownedTag) {
      const removed = await docker(['image', 'rm', '--no-prune', TAG]);
      const imageInventory = await docker(['image', 'ls', '--filter', `reference=${TAG}`, '--format', '{{.Repository}}:{{.Tag}}']);
      imageCleanup = removed.ok && imageInventory.ok && !imageInventory.stdout.toString().trim();
    }
    report.cleanup = { containers_absent: inventory.ok && [...containers].every(name => !names.includes(name)),
      cli_processes_closed: live.size === 0 && report.commands.every(item => item.close_confirmed),
      daemon_mutations_confirmed: report.commands.every(item => !item.daemon_mutation_uncertain), owned_image_tag_removed: imageCleanup };
    report.image_retention = 'Pinned base, other tags and shared build-cache layers retained; no ID/force/prune image removal.';
    report.completed_at = new Date().toISOString();
    report.results.software_fallback_rejection_verified = softwareRejected(report.results.browser_diagnostics);
    report.hardware_acceptance = hardwareAccepted(report);
    fs.writeFileSync(path.join(ROOT, 'docs/remotion-gpu-acceptance.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ hardware_acceptance: report.hardware_acceptance, hardware_probe: report.results.hardware_probe,
      render: report.results.render, output_bytes: report.results.output_bytes, cleanup: report.cleanup, failure: report.failure, gate: report.gate }, null, 2));
    process.exitCode = report.hardware_acceptance ? 0 : 1;
  }
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { validVideo, softwareRejected, hardwareAccepted };

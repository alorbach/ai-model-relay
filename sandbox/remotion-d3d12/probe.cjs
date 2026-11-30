'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');

const IMAGE = 'sha256:90103e6dcd76f1540bc29df037e66cf28bdff97e2bd6556446a405b5dcbd60c3';
const ADAPTER = 'NVIDIA GeForce RTX 3060';
const DRIVER_PINS = Object.freeze({
  '/usr/lib/wsl/lib/libd3d12.so': 'b3d78d409a4dbbe8612551fc0c0d746d3e58d7997ee7eba78ce1064d77cfa8c3',
  '/usr/lib/wsl/lib/libd3d12core.so': 'a4104a2022932d8e6c714f103ebd89db1c5bdbf36fe92151c88d3d93d4e3894d',
  '/usr/lib/wsl/lib/libdxcore.so': '83d1671a839bcf71709349e77cd68341515df2e63080765618876996a0f4190c',
  '/usr/lib/wsl/drivers/nv_dispi.inf_amd64_da865124972e1f80/libnvwgf2umx.so': '5b9bc430cd506c2c0e75e3168617dd5703825b0540db5b0b2f5b713683628b74',
});
const DRIVER_FILES = Object.freeze(Object.keys(DRIVER_PINS));
const MAX_VIDEO = 512 * 1024;
const COMPOSITOR = '/opt/relay/node_modules/@remotion/compositor-linux-x64-gnu';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function hardwareRenderer(value) {
  return typeof value === 'string' && value.length <= 512 && /\bANGLE\b/.test(value) &&
    /\bD3D12\s*\(NVIDIA GeForce RTX 3060\)/.test(value) &&
    !/swiftshader|llvmpipe|softpipe|software|lavapipe|microsoft basic|\bwarp\b|\bsubzero\b/i.test(value);
}

function rendererCategory(value) {
  if (typeof value !== 'string' || !value || value.length > 512) return 'unavailable';
  if (hardwareRenderer(value)) return 'nvidia_d3d12';
  if (/swiftshader|\bsubzero\b/i.test(value)) return 'swiftshader';
  if (/llvmpipe/i.test(value)) return 'llvmpipe';
  if (/softpipe|software|lavapipe|microsoft basic|\bwarp\b/i.test(value)) return 'software';
  if (/\b(?:d3d12|direct3d12)\b/i.test(value)) return 'other_d3d12';
  return /nvidia/i.test(value) ? 'other_nvidia' : 'other';
}

function featureCategory(value) {
  if (typeof value !== 'string' || !value || value.length > 64) return 'unavailable';
  if (value === 'enabled') return 'enabled';
  if (/software/i.test(value)) return 'software';
  return /^(disabled|unavailable)(_|$)/.test(value) ? 'disabled' : 'other';
}

function workerBoundary(gpu, driverImage = gpu) {
  assert.equal(process.getuid(), 10001);
  assert.equal(process.getgid(), 10001);
  const status = fs.readFileSync('/proc/self/status', 'utf8');
  assert.match(status, /^NoNewPrivs:\s+1$/m);
  assert.match(status, /^CapEff:\s+0+$/m);
  assert.match(status, /^Seccomp:\s+2$/m);
  assert.deepEqual(fs.readdirSync('/sys/class/net'), ['lo']);
  assert.equal(fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n').length, 1);
  assert.equal(process.env.NVIDIA_VISIBLE_DEVICES, 'void');
  assert.ok(!Object.keys(process.env).some(key => /TOKEN|PASSWORD|PROXY|AUTH|DISPLAY|PULSE/i.test(key)));
  for (const socket of ['/mnt/wslg', '/tmp/.X11-unix', '/run/docker.sock']) assert.ok(!fs.existsSync(socket));
  assert.ok(!fs.readdirSync('/dev').some(name => /nvidia|^dri$/.test(name)));
  assert.equal(fs.existsSync('/dev/dxg'), gpu);
  if (gpu) assert.ok(fs.lstatSync('/dev/dxg').isCharacterDevice());
  if (!driverImage) {
    for (const file of DRIVER_FILES) assert.ok(!fs.existsSync(file));
    return {};
  }
  for (const file of DRIVER_FILES) {
    assert.equal(fs.realpathSync(file), file);
    assert.ok(fs.lstatSync(file).isFile());
    assert.equal(hash(fs.readFileSync(file)), DRIVER_PINS[file]);
  }
  return DRIVER_PINS;
}

async function verifyBrowser(browser, diagnostics) {
  diagnostics.step = 'cdp_gpu';
  const info = (await browser.connection.send('SystemInfo.getInfo')).value?.gpu;
  const cdp = info?.auxAttributes?.glRenderer || null;
  const features = info?.featureStatus || null;
  diagnostics.cdp = rendererCategory(cdp);
  diagnostics.webgl_feature = featureCategory(features?.webgl);
  diagnostics.webgl2_feature = featureCategory(features?.webgl2);
  diagnostics.step = 'cdp_command_line';
  const args = (await browser.connection.send('Browser.getBrowserCommandLine')).value?.arguments;
  const flags = Array.isArray(args) ? args.filter(arg => typeof arg === 'string' &&
    /^--(?:use-gl|use-angle|ozone-platform|enable-gpu|disable-software-rasterizer|enable-unsafe-swiftshader|no-sandbox)(?:=|$)/.test(arg)) : [];
  diagnostics.flags = !Array.isArray(args) ? 'unavailable' : hardwareFlags(flags) ? 'expected' : 'unexpected';
  diagnostics.step = 'page_open';
  const page = await browser.newPage({ context: () => null, logLevel: 'error', indent: false,
    pageIndex: 0, onBrowserLog: null, onLog: () => {} });
  let webgl;
  try {
    diagnostics.step = 'webgl';
    webgl = await page.evaluate(() => {
      const settings = { failIfMajorPerformanceCaveat: true };
      const gl1 = document.createElement('canvas').getContext('webgl', settings);
      const gl2 = document.createElement('canvas').getContext('webgl2', settings);
      const renderer = gl => {
        const extension = gl?.getExtension('WEBGL_debug_renderer_info');
        return extension ? gl.getParameter(extension.UNMASKED_RENDERER_WEBGL) : null;
      };
      if (!gl2) return { webgl: renderer(gl1), webgl2: null, gl1: !!gl1, gl2: false, pixel: null };
      gl2.clearColor(1, 0, 0, 1);
      gl2.clear(gl2.COLOR_BUFFER_BIT);
      const pixel = new Uint8Array(4);
      gl2.readPixels(0, 0, 1, 1, gl2.RGBA, gl2.UNSIGNED_BYTE, pixel);
      return { webgl: renderer(gl1), webgl2: renderer(gl2), gl1: !!gl1, gl2: true, pixel: gl2.getError() === gl2.NO_ERROR ? [...pixel] : null };
    });
    diagnostics.webgl = webgl.gl1 ? rendererCategory(webgl.webgl) : 'context_unavailable';
    diagnostics.webgl2 = webgl.gl2 ? rendererCategory(webgl.webgl2) : 'context_unavailable';
    diagnostics.readback = !Array.isArray(webgl.pixel) ? 'unavailable' : readbackPassed(webgl.pixel) ? 'passed' : 'mismatch';
    diagnostics.step = 'page_close';
  } finally {
    await page.close();
  }
  diagnostics.step = 'complete';
  return { ...webgl, cdp, features, flags };
}

function hardwareFlags(flags) {
  return ['--use-gl=angle', '--use-angle=gl-egl', '--ozone-platform=headless', '--disable-software-rasterizer'].every(flag => flags.includes(flag)) &&
    flags.filter(flag => /^--use-(gl|angle)=/.test(flag)).length === 2 &&
    !flags.some(flag => flag.startsWith('--enable-unsafe-swiftshader'));
}

function readbackPassed(pixel) {
  return JSON.stringify(pixel) === '[255,0,0,255]';
}

function accepted(value) {
  return [value.webgl, value.webgl2, value.cdp].every(hardwareRenderer) &&
    value.features?.webgl === 'enabled' && value.features?.webgl2 === 'enabled' &&
    readbackPassed(value.pixel) && hardwareFlags(value.flags);
}

const fixture = `
import React, {useLayoutEffect, useRef} from 'react';
import {Composition, registerRoot, useCurrentFrame} from 'remotion';
function Scene() {
  const frame = useCurrentFrame();
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const gl = ref.current?.getContext('webgl2', {failIfMajorPerformanceCaveat: true, preserveDrawingBuffer: true});
    const extension = gl?.getExtension('WEBGL_debug_renderer_info');
    const renderer = extension ? gl.getParameter(extension.UNMASKED_RENDERER_WEBGL) : '';
    if (!(${hardwareRenderer.toString()})(renderer)) throw new Error('fixture-hardware-webgl-required');
    gl.clearColor(frame / 29, 0.25, 0.75, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.finish();
  }, [frame]);
  return <canvas ref={ref} width={128} height={128}/>;
}
registerRoot(() => <Composition id="D3D12Fixture" component={Scene} width={128} height={128} fps={30} durationInFrames={30}/>);
`;

async function probe() {
  const diagnostics = { stage: 'worker_boundary', outcome: 'error' };
  const report = { fixture_sha256: hash(fixture), accepted: false, renderer_check: diagnostics };
  let browser;
  try {
    const libraries = workerBoundary(true);
    report.libraries = libraries;
    diagnostics.stage = 'load_browser';
    const load = createRequire('/opt/relay/package.json');
    const { openBrowser, selectComposition, renderMedia } = load('@remotion/renderer');
    const { bundle } = load('@remotion/bundler');
    const { CHROMIUM, chromiumOptions } = load('./gpu.cjs');
    diagnostics.stage = 'open_browser';
    browser = await openBrowser('chrome', { browserExecutable: CHROMIUM, chromeMode: 'chrome-for-testing', logLevel: 'error',
      chromiumOptions: { ...chromiumOptions, flags: { ...chromiumOptions.flags, 'ozone-platform': 'headless', 'enable-gpu': true } } });
    diagnostics.stage = 'pre_render';
    diagnostics.before = {};
    if (!accepted(await verifyBrowser(browser, diagnostics.before))) {
      diagnostics.outcome = 'rejected';
      throw new Error('hardware-webgl-required');
    }

    diagnostics.stage = 'render';
    fs.mkdirSync('/tmp/fixture/public', { recursive: true });
    fs.symlinkSync('/opt/relay/node_modules', '/tmp/fixture/node_modules');
    fs.writeFileSync('/tmp/fixture/index.tsx', fixture);
    const serveUrl = await bundle({ entryPoint: '/tmp/fixture/index.tsx', publicDir: '/tmp/fixture/public',
      outDir: '/tmp/bundle', enableCaching: false, onProgress: () => {} });
    const composition = await selectComposition({ serveUrl, id: 'D3D12Fixture', puppeteerInstance: browser, logLevel: 'error' });
    assert.deepEqual([composition.width, composition.height, composition.fps, composition.durationInFrames], [128, 128, 30, 30]);
    await renderMedia({ composition, serveUrl, puppeteerInstance: browser, outputLocation: '/tmp/fixture.mp4',
      codec: 'h264', pixelFormat: 'yuv420p', concurrency: 1, offthreadVideoThreads: 1, logLevel: 'error', timeoutInMilliseconds: 30000 });

    diagnostics.stage = 'post_render';
    diagnostics.after = {};
    if (!accepted(await verifyBrowser(browser, diagnostics.after))) {
      diagnostics.outcome = 'rejected';
      throw new Error('hardware-webgl-required');
    }
    diagnostics.stage = 'verify_worker_output';
    assert.deepEqual(workerBoundary(true), libraries);
    const size = fs.statSync('/tmp/fixture.mp4').size;
    assert.ok(size >= 32 && size <= MAX_VIDEO);
    const bytes = fs.readFileSync('/tmp/fixture.mp4');
    report.media = bytes.toString('base64');
    report.accepted = true;
    diagnostics.stage = 'complete';
    diagnostics.outcome = 'passed';
  } catch {
    report.failure = diagnostics.outcome === 'rejected' ? 'hardware-webgl-required' : diagnostics.stage;
  }
  if (browser) {
    try {
      await browser.close({ silent: true });
    } catch {
      diagnostics.stage = 'close_browser';
      diagnostics.outcome = 'error';
      delete report.media;
      report.accepted = false;
      report.failure = diagnostics.stage;
    }
  }
  return report;
}

function verifyVideo() {
  workerBoundary(false);
  const input = Buffer.alloc(MAX_VIDEO + 1);
  let position = 0;
  while (position < input.length) {
    const read = fs.readSync(0, input, position, input.length - position);
    if (read === 0) break;
    position += read;
  }
  const bytes = input.subarray(0, position);
  assert.ok(bytes.length >= 32 && bytes.length <= MAX_VIDEO);
  const file = '/tmp/fixture.mp4';
  fs.writeFileSync(file, bytes);
  const run = (program, args) => {
    const result = spawnSync(`${COMPOSITOR}/${program}`, args, { timeout: 15000, maxBuffer: 2 * 1024 ** 2 });
    assert.equal(result.status, 0);
    return result.stdout;
  };
  const metadata = JSON.parse(run('ffprobe', ['-v', 'error', '-count_frames', '-show_streams', '-show_format', '-of', 'json', file]).toString('utf8'));
  assert.equal(metadata.streams.length, 1);
  const stream = metadata.streams[0];
  assert.deepEqual([stream.codec_type, stream.codec_name, stream.pix_fmt, stream.width, stream.height, stream.r_frame_rate, Number(stream.nb_read_frames)],
    ['video', 'h264', 'yuv420p', 128, 128, '30/1', 30]);
  assert.ok(Math.abs(Number(metadata.format.duration) - 1) < 0.05);
  const rgb = run('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-vsync', '0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
  const pixels = verifyPixels(rgb);
  return { sha256: hash(bytes), bytes: bytes.length, width: stream.width, height: stream.height, fps: stream.r_frame_rate,
    frames: Number(stream.nb_read_frames), seconds: Number(metadata.format.duration), codec: stream.codec_name, pixel_format: stream.pix_fmt, pixels };
}

function verifyPixels(rgb) {
  const frameBytes = 128 * 128 * 3;
  assert.equal(rgb.length, frameBytes * 30);
  const samples = [0, 7, 14, 22, 29].map(frame => {
    const pos = frame * frameBytes + (64 * 128 + 64) * 3;
    const pixel = [...rgb.subarray(pos, pos + 3)];
    const expected = [Math.round(frame / 29 * 255), 64, 191];
    assert.ok(pixel.every((value, channel) => Math.abs(value - expected[channel]) <= 12), 'decoded fixture pixel mismatch');
    return { frame, rgb: pixel };
  });
  assert.ok(samples.every((sample, index) => index === 0 || sample.rgb[0] > samples[index - 1].rgb[0]), 'decoded fixture red channel did not increase');
  return samples;
}

module.exports = { IMAGE, ADAPTER, DRIVER_FILES, DRIVER_PINS, MAX_VIDEO, accepted, hardwareRenderer, workerBoundary, probe, verifyBrowser, verifyVideo, verifyPixels };

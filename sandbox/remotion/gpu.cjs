'use strict';

// This file and the browser are immutable image code. Probe before loading any
// project, and reuse that same browser for composition selection and rendering.
const CHROMIUM = '/usr/bin/chromium';
const chromiumOptions = Object.freeze({
  gl: 'angle-egl',
  flags: {
    'disable-software-rasterizer': true,
    'enable-unsafe-swiftshader': false,
    'disable-dev-shm-usage': true,
  },
});
function assertHardware(value) {
  if (!value || value.webgl !== true || value.webgl2 !== true || value.readback !== true ||
      typeof value.renderer !== 'string' || value.renderer.length > 512 ||
      !/ANGLE/i.test(value.renderer) || !/NVIDIA/i.test(value.renderer) ||
      /swiftshader|llvmpipe|softpipe|software|lavapipe|microsoft basic/i.test(value.renderer) ||
      value.feature_status !== 'enabled') throw new Error('hardware-webgl-required');
  return value;
}
async function verifyBrowser(browser) {
  const info = await browser.connection.send('SystemInfo.getInfo');
  const featureStatus = info.value?.gpu?.featureStatus?.webgl;
  const page = await browser.newPage({ context: () => null, logLevel: 'error', indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => {} });
  try {
    const result = await page.evaluate(() => {
      const canvas = document.createElement('canvas'); canvas.width = 2; canvas.height = 2;
      const gl = canvas.getContext('webgl2', { failIfMajorPerformanceCaveat: true });
      const gl1 = document.createElement('canvas').getContext('webgl', { failIfMajorPerformanceCaveat: true });
      if (!gl || !gl1) return { webgl: !!gl1, webgl2: !!gl, readback: false, renderer: '' };
      const extension = gl.getExtension('WEBGL_debug_renderer_info');
      gl.clearColor(1, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
      const pixel = new Uint8Array(4); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      return { webgl: true, webgl2: true, readback: pixel[0] === 255 && pixel[1] === 0 && pixel[2] === 0 && pixel[3] === 255 && gl.getError() === gl.NO_ERROR,
        renderer: extension ? gl.getParameter(extension.UNMASKED_RENDERER_WEBGL) : '' };
    });
    return assertHardware({ ...result, feature_status: featureStatus });
  } finally { await page.close(); }
}
async function openVerifiedBrowser() {
  const { openBrowser } = require('@remotion/renderer');
  const browser = await openBrowser('chrome', { browserExecutable: CHROMIUM, chromeMode: 'chrome-for-testing', chromiumOptions, logLevel: 'error' });
  try { return { browser, gpu: await verifyBrowser(browser) }; }
  catch (error) { await browser.close({ silent: true }); throw error; }
}
module.exports = { CHROMIUM, chromiumOptions, assertHardware, openVerifiedBrowser, verifyBrowser };
if (require.main === module) {
  (async () => {
    const { browser, gpu } = await openVerifiedBrowser();
    try { process.stdout.write(JSON.stringify(gpu)); }
    finally { await browser.close({ silent: true }); }
  })().catch(() => { process.stderr.write('hardware-webgl-unavailable\n'); process.exitCode = 1; });
}

'use strict';
const fs = require('fs');
const { pipeline } = require('stream/promises');
const { bundle } = require('@remotion/bundler');
const { selectComposition, renderMedia } = require('@remotion/renderer');
const { openVerifiedBrowser, verifyBrowser } = require('./gpu.cjs');

(async () => {
  // Normal package/bundler logs cannot corrupt the media channel. Source code
  // can still forge stdout; the caller MUST independently validate all media.
  const mediaOutput = fs.createWriteStream(null, { fd: 1, autoClose: false });
  process.stdout.write = process.stderr.write.bind(process.stderr);
  const settings = JSON.parse(process.env.RELAY_REMOTION_SETTINGS);
  const { browser } = await openVerifiedBrowser();
  try {
    // Do not load remotion.config.*, webpack config, npm scripts or a
    // client-selected Node entry point. Bundler plugins still execute only in
    // this egress-isolated container, with no explicit host bind mounts or
    // inherited credentials. NVIDIA runtime driver/device injection remains.
    const serveUrl = await bundle({ entryPoint: '/tmp/project/src/index.tsx', outDir: '/tmp/bundle', publicDir: '/tmp/project/public', onProgress: () => {} });
    const composition = await selectComposition({ serveUrl, id: settings.composition_id, inputProps: settings.props, puppeteerInstance: browser, logLevel: 'error' });
    if (composition.width !== settings.width || composition.height !== settings.height || composition.fps !== settings.fps || composition.durationInFrames !== settings.frames) throw new Error('composition-metadata-mismatch');
    await renderMedia({ serveUrl, composition, inputProps: settings.props,
      codec: settings.codec, pixelFormat: 'yuv420p', outputLocation: '/tmp/result.mp4',
      concurrency: settings.concurrency, puppeteerInstance: browser, logLevel: 'error',
      offthreadVideoThreads: 1, offthreadVideoCacheSizeInBytes: 128 * 1024 ** 2,
      mediaCacheSizeInBytes: 128 * 1024 ** 2, timeoutInMilliseconds: 30000,
    });
    await verifyBrowser(browser);
    const stat = fs.statSync('/tmp/result.mp4');
    if (!stat.isFile() || stat.size < 32 || stat.size > 1024 ** 3) throw new Error('output-limit');
    await pipeline(fs.createReadStream('/tmp/result.mp4'), mediaOutput);
  } finally { await browser.close({ silent: true }); }
})().catch(() => { process.stderr.write('remotion-render-failed\n'); process.exitCode = 1; });

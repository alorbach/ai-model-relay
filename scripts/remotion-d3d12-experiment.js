'use strict';

const assert = require('node:assert/strict');
const { runExperiment, MAINTENANCE } = require('../src/remotion-d3d12-experiment');
const { tar } = require('./remotion-registry-network-acceptance');

async function main(mode, confirmation) {
  assert.equal(process.platform, 'win32');
  assert.equal(confirmation, mode === '--hardware' ? MAINTENANCE : undefined, 'explicit GPU maintenance confirmation required');
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const report = await runExperiment(mode, { signal: controller.signal, createTar: tar });
    console.log(JSON.stringify(report, null, 2));
    const complete = mode === '--hardware' ? report.hardware_acceptance : !report.failure && Object.values(report.cleanup).every(Boolean);
    process.exitCode = complete ? 0 : 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

if (require.main === module) {
  Promise.resolve().then(() => {
    assert.ok(process.argv.length <= 4, 'unexpected experiment arguments');
    return main(process.argv[2], process.argv[3]);
  }).catch(error => {
    process.stderr.write(String(error.message) + '\n');
    process.exitCode = 1;
  });
}

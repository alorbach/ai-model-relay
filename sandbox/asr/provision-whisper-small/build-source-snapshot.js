'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function snapshotBuildSources(root, context, variant) {
  const hashes = {};
  const capture = (directory, files) => {
    for (const file of files) hashes[file] = crypto.createHash('sha256').update(fs.readFileSync(path.join(directory, file))).digest('hex');
  };
  capture(context, ['Dockerfile', '.dockerignore', 'verify-assets.py', 'model.lock.json', 'debian.lock.json', 'worker.lock.json', 'runtime-requirements.lock']);
  capture(root, ['build.js', 'build-context.js', 'build-source-snapshot.js', 'resolve-debian.py']);
  if (variant) capture(root, ['model-variant.js', 'asset-paths.js']);
  return Object.freeze(hashes);
}
module.exports = { snapshotBuildSources };

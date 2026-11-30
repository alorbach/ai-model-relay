'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { createLockedBuildContext, removeBuildContext } = require('./build-context');
const { snapshotBuildSources } = require('./build-source-snapshot');
const { createSafeAssetPaths } = require('./asset-paths');
const { selectVariant } = require('./model-variant');
const root = __dirname;
const safe = createSafeAssetPaths(path.resolve(root, '..', '..', '..'));
const docker = process.env.ASR_PROVISION_DOCKER || 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe';
const host = process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
const baseId = 'sha256:9050d09204aaab04163b536993e3c185049bd7237c62add51959d1c5e4095904';
const baseTag = 'relay-asr-provision:tiny-locked-20261129';
function cli(args) {
  const result = spawnSync(docker, ['--host', host, ...args], { shell: false, windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 ** 2 });
  if (result.error || result.status !== 0) throw Error(`Docker ${args[0]} failed: ${result.stderr || result.error?.message || ''}`);
  return result.stdout;
}
let contextDir;
try {
  const variant = selectVariant(process.argv.slice(2));
  const output = variant?.directory || root;
  const outputTag = variant?.tag || 'relay-asr-legacy:whisper-small-optimized-locked-20261130';
  const debian = JSON.parse(fs.readFileSync(path.join(root, 'debian.lock.json'), 'utf8').replace(/^\uFEFF/, ''));
  if (debian.intended_base_image !== baseId || debian.resolver_environment_unverified !== true) throw Error('Debian lock must truthfully identify its intended base and unattested resolver environment');
  const base = JSON.parse(cli(['image', 'inspect', baseTag]))[0];
  if (base.Id !== baseId || base.Os !== 'linux' || base.Architecture !== 'amd64') throw Error('Pinned local base mismatch');
  contextDir = createLockedBuildContext(root, variant?.directory);
  // Freeze evidence before Docker starts. Embedded inputs come from the same
  // immutable private context consumed by Docker, never a later mutable tree.
  const hashes = snapshotBuildSources(root, contextDir, variant);
  if (variant && hashes['model.lock.json'] !== variant.sha256) throw Error('Model lock changed while creating the offline build context');
  const log = safe.assertPath(path.join(output, 'build.log'), 'file', true);
  const receiptFile = safe.assertPath(path.join(output, 'image.receipt.json'), 'file', true);
  const result = spawnSync(docker, ['--host', host, 'build', '--platform', 'linux/amd64', '--network', 'none', '--pull=false', '--progress', 'plain', '--tag', outputTag, '--file', path.join(contextDir, 'Dockerfile'), contextDir], {
    shell: false, windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 ** 2,
  });
  safe.assertPath(log, 'file', true);
  fs.writeFileSync(log, String(result.stdout || '') + String(result.stderr || ''));
  if (result.error || result.status !== 0) throw Error('Offline build failed; see build.log');
  const image = JSON.parse(cli(['image', 'inspect', outputTag]))[0];
  if (image.Os !== 'linux' || image.Architecture !== 'amd64' ||
      !base.RootFS.Layers.every((layer, index) => image.RootFS.Layers[index] === layer)) throw Error('Built image does not inherit the pinned Linux/amd64 base layers');
  if (JSON.parse(cli(['image', 'inspect', baseTag]))[0].Id !== baseId) throw Error('Base tag changed during build');
  const receipt = { image_id: image.Id, tag: outputTag, base_image_id: baseId, base_layers_verified: true,
    ...(variant ? { model_id: variant.id, repository: variant.lock.repository, revision: variant.lock.revision } : {}),
    base_verification: 'docker_image_inspect_and_inherited_layer_prefix', resolver_environment_verified: false,
    size_bytes: image.Size, os: image.Os, architecture: image.Architecture, source_sha256: hashes,
    gpu_tested: false, runtime_evidence_granted: false };
  safe.assertPath(receiptFile, 'file', true);
  fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + '\n');
  console.log(JSON.stringify(receipt, null, 2));
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally { if (contextDir) removeBuildContext(contextDir); }

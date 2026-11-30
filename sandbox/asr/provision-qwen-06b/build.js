'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createContext, cleanupContext } = require('./build-context');
const { sha256 } = require('./prepare');
const { createSafeAssetPaths } = require('../provision-whisper-small/asset-paths');

const repository = path.resolve(__dirname, '../../..');
const shared = path.resolve(__dirname, '../provision-whisper-small');
const safe = createSafeAssetPaths(repository);
const docker = process.env.ASR_PROVISION_DOCKER || (process.platform === 'win32'
  ? 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe' : '/usr/bin/docker');
const host = process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
const baseId = 'sha256:cbb9b88f23033f05a8160db466a79841983095bad98468ba4dbab9eabb06a330';
const baseTag = `relay-upscale-image-base:${baseId.slice('sha256:'.length)}`;
const providers = ['qwen-asr', 'qwen-aligner'];

function cli(args, timeout = 10000) {
  return spawnSync(docker, ['--host', host, ...args], {
    shell: false, windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 ** 2, timeout,
  });
}

function inspect(ref) {
  const result = cli(['image', 'inspect', ref]);
  if (result.error || result.status !== 0) throw Error(`Image inspection failed for ${ref}`);
  const [image] = JSON.parse(result.stdout);
  return image;
}

async function main() {
  if (!path.isAbsolute(docker)) throw Error('Docker executable must be an absolute path');
  const base = inspect(baseTag);
  if (base.Id !== baseId || base.Os !== 'linux' || base.Architecture !== 'amd64' || !base.RootFS.Layers.length) throw Error('Immutable local base mismatch');
  const buildLog = path.join(__dirname, 'build.log');
  const tools = [__filename, path.join(__dirname, 'build-context.js'), path.join(__dirname, 'prepare.js'), path.join(shared, 'asset-paths.js')];
  const hostHashes = Object.fromEntries(await Promise.all(tools.map(async file => [
    path.relative(repository, file).split(path.sep).join('/'), await sha256(safe.assertPath(file)),
  ])));
  const context = await createContext(__dirname, repository, shared);
  let result;
  try {
    await safe.writeFile(buildLog, '');
    const images = [];
    for (const provider of providers) {
      const tag = `relay-asr-legacy:${provider}-06b-locked-20261130`;
      if (inspect(baseTag).Id !== baseId) throw Error('Base tag changed before build');
      console.log(`Building ${provider} with networking disabled`);
      const build = cli(['build', '--builder', 'default', '--platform', 'linux/amd64', '--network', 'none', '--pull=false', '--progress', 'plain',
        '--target', provider, '--tag', tag, '--file', path.join(context.directory, 'Dockerfile'), context.directory], 30 * 60 * 1000);
      await fs.promises.appendFile(safe.assertPath(buildLog), `${provider}\n${build.stdout || ''}${build.stderr || ''}\n`);
      if (build.error || build.status !== 0) throw Error(`Offline ${provider} build failed; see build.log`);
      const image = inspect(tag);
      if (inspect(baseTag).Id !== baseId || !base.RootFS.Layers.every((layer, index) => image.RootFS.Layers[index] === layer)) throw Error('Base identity changed or layer ancestry differs');
      if (image.Os !== 'linux' || image.Architecture !== 'amd64' || image.Config.User !== '10001:10001' ||
          JSON.stringify(image.Config.Entrypoint) !== JSON.stringify(['/usr/bin/python3', '/opt/relay/legacy_asr.py'])) throw Error('Unexpected image entry configuration');
      images.push({ provider, image_id: image.Id, tag, size_bytes: image.Size, added_size_bytes: image.Size - base.Size, layers: image.RootFS.Layers });
    }
    const [asr, aligner] = images;
    if (asr.image_id === aligner.image_id || asr.layers.length !== aligner.layers.length ||
        !asr.layers.slice(0, -1).every((layer, index) => aligner.layers[index] === layer) || asr.layers.at(-1) === aligner.layers.at(-1)) {
      throw Error('Images did not share the expected model and dependency layers');
    }
    result = { images: images.map(({ layers, ...image }) => image), base_image_id: baseId, base_size_bytes: base.Size,
      os: base.Os, architecture: base.Architecture, base_layers_verified: true, runtime_layers_shared: true,
      context_sha256: context.hashes, host_sha256: hostHashes, gpu_tested: false, runtime_evidence_granted: false };
  } finally {
    cleanupContext(context.directory);
  }
  await safe.writeFile(path.join(__dirname, 'image.receipt.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
}

module.exports = { cli, inspect, docker };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { createCpuVerifier } = require('../provision-whisper-small/verify-cpu');
const { selectCpuImages } = require('../provision-qwen-06b/verify-cpu');

const imageId = /^sha256:[0-9a-f]{64}$/;
const source = filename => fs.readFileSync(path.resolve(__dirname, filename), 'utf8').replace(/\r\n/g, '\n');
const sha = value => createHash('sha256').update(value).digest('hex');

async function main() {
  const args = process.argv.slice(2);
  const alignmentRetry = args.length === 1 && args[0] === 'alignment-retry';
  const inferenceEvidence = args.length === 1 && args[0] === 'inference-evidence';
  if (args.length && !alignmentRetry && !inferenceEvidence) throw Error('Expected no argument, alignment-retry or inference-evidence');
  const overlay = inferenceEvidence ? 'inference-evidence' : alignmentRetry ? 'alignment-retry' : 'diagnostics';
  const win = process.platform === 'win32';
  if (!win && process.platform !== 'linux') throw Error('The local Docker verifier requires Windows or Linux');
  const docker = process.env.ASR_PROVISION_DOCKER || (win
    ? 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe' : '/usr/bin/docker');
  if (!path.isAbsolute(docker)) throw Error('The Docker executable must be an absolute path');
  const host = win ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
  const env = { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', DOCKER_BUILDKIT: '0',
    ...(win ? { SystemRoot: process.env.SystemRoot } : {}) };

  function cli(args, timeout) {
    const result = spawnSync(docker, ['--host', host, ...args], { env, windowsHide: true,
      timeout, encoding: 'utf8', maxBuffer: 1024 * 1024 });
    if (result.error || result.status !== 0) throw Error(`Docker ${args[0]} ${args[1]} failed`);
    return result.stdout;
  }

  function inspect(tag, expectedId) {
    const [image] = JSON.parse(cli(['image', 'inspect', tag], 20000));
    if (!imageId.test(image?.Id) || (expectedId && image.Id !== expectedId) || image.Os !== 'linux' || image.Architecture !== 'amd64' ||
        image.Config.User !== '10001:10001' || JSON.stringify(image.Config.Entrypoint) !== '["/usr/bin/python3","/opt/relay/legacy_asr.py"]' ||
        !image.RootFS.Layers?.length || !image.RootFS.Layers.every(layer => imageId.test(layer))) throw Error('Unexpected image identity or configuration');
    return image;
  }

  if (cli(['info', '--format', '{{.DefaultRuntime}}'], 20000).trim() !== 'runc') {
    throw Error('The offline build requires Docker to default to runc');
  }

  const qwen = name => source(`../provision-qwen-06b/${name}`);
  const smallReceipt = qwen('image.receipt.json');
  const bigReceipt = qwen('image-17b.receipt.json');
  const paired = qwen('model.lock.json');
  const variant = qwen('model-17b.lock.json');
  const models = selectCpuImages(JSON.parse(smallReceipt), paired);
  const modelIds = ['qwen3-asr-0.6b', 'qwen3-forced-aligner-0.6b'];
  const memoryLimits = [6, 4];
  let pins = JSON.parse(smallReceipt).images;
  let diagnosticsReceipt, knownDiagnosticBuild, retryReceipt;
  let recipe = source;
  let buildInputs = ['Dockerfile', '.dockerignore', 'instrument-workers.py'];
  if (alignmentRetry || inferenceEvidence) {
    diagnosticsReceipt = source('cpu-overlay.receipt.json');
    knownDiagnosticBuild = JSON.parse(diagnosticsReceipt);
    pins = modelIds.map((id, index) => {
      const parent = knownDiagnosticBuild.images.find(entry => entry.model_id === id);
      assert.equal(parent?.parent_image_id, models[index].image);
      assert.equal(parent.cpu?.cpu_model_loaded, true);
      assert.equal(parent.cpu?.container_removed, true);
      return parent;
    });
    if (inferenceEvidence) {
      retryReceipt = source('../qwen-alignment-retry/cpu-overlay.receipt.json');
      const retries = JSON.parse(retryReceipt).images;
      pins = pins.map((diagnostics, index) => {
        const parent = retries.find(entry => entry.model_id === modelIds[index]);
        assert.equal(parent?.parent_image_id, diagnostics.image_id);
        assert.equal(parent.cpu?.cpu_model_loaded, true);
        assert.equal(parent.cpu?.container_removed, true);
        return parent;
      });
    }
    recipe = name => source(`../qwen-${overlay}/${name}`);
    buildInputs = ['Dockerfile', inferenceEvidence ? 'qwen_inference_evidence.py' : 'qwen_alignment_retry.py'];
  } else {
    models.push(...selectCpuImages(JSON.parse(bigReceipt), paired, variant));
    pins.push(JSON.parse(bigReceipt));
    modelIds.push('qwen3-asr-1.7b');
    memoryLimits.push(8);
  }
  const buildFiles = Object.fromEntries(buildInputs.map(name => [name, recipe(name)]));
  const buildHashes = Object.fromEntries(Object.entries(buildFiles).map(([name, value]) => [name, sha(value)]));
  const workerLock = recipe('worker.overlay.lock.json');
  const workers = JSON.parse(workerLock);
  assert.deepEqual(Object.keys(workers).sort(), ['asr-qwen-runner.py', 'legacy_asr.py',
    ...(alignmentRetry || inferenceEvidence ? ['qwen_alignment_retry.py'] : []),
    ...(inferenceEvidence ? ['qwen_inference_evidence.py'] : [])]);
  assert.ok(Object.values(workers).every(digest => /^[0-9a-f]{64}$/.test(digest)));
  if (alignmentRetry) assert.equal(workers['qwen_alignment_retry.py'], buildHashes['qwen_alignment_retry.py']);
  if (inferenceEvidence) assert.equal(workers['qwen_inference_evidence.py'], buildHashes['qwen_inference_evidence.py']);
  const baseCpu = qwen('verify-cpu.py');
  const smoke = source('verify-overlay.py');
  const anchor = "assert assets.sha256_file(relay / entry['file']) == entry['sha256']";
  assert.equal(baseCpu.split(anchor).length, 2);
  const parentWorkerLockSha = sha(qwen('worker.lock.json'));
  const instrumentSha = knownDiagnosticBuild?.build_source_sha256['instrument-workers.py'] || buildHashes['instrument-workers.py'];
  const prelude = `overlay_installer_sha256 = ${JSON.stringify(instrumentSha)}\n` +
    `parent_worker_lock_sha256 = ${JSON.stringify(parentWorkerLockSha)}\n` +
    `overlay_worker_sha256 = ${JSON.stringify(workers)}\n`;
  const verificationScript = Buffer.from(prelude + smoke + '\n' +
    baseCpu.replace(anchor, "assert assets.sha256_file(relay / entry['file']) == overlay_worker_sha256[entry['file']]"));
  const receipt = { build_source_sha256: buildHashes,
    parent_receipt_sha256: { 'image.receipt.json': sha(smallReceipt),
      ...(diagnosticsReceipt ? { 'qwen-diagnostics/cpu-overlay.receipt.json': sha(diagnosticsReceipt) } : { 'image-17b.receipt.json': sha(bigReceipt) }),
      ...(retryReceipt ? { 'qwen-alignment-retry/cpu-overlay.receipt.json': sha(retryReceipt) } : {}) },
    parent_worker_lock_sha256: parentWorkerLockSha, overlay_worker_lock_sha256: sha(workerLock),
    overlay_worker_sha256: workers, cpu_verifier_source_sha256: sha(baseCpu), cpu_smoke_source_sha256: sha(smoke),
    cpu_script_sha256: sha(verificationScript), cpu_harness_sha256: sha(source('../provision-whisper-small/verify-cpu.js')),
    build_harness_sha256: sha(source('build-and-verify-cpu.js')), input_line_endings: 'LF',
    build: { platform: 'linux/amd64', builder: 'docker_legacy', network: 'none', pull: false },
    verification: { runtime: 'runc', network: 'none', host_mounts: false, read_only_root: true },
    images: [], gpu_tested: false, inference_tested: false, runtime_evidence_granted: false, activation_approved: false };

  const parents = pins.map((pin, index) => {
    if (inferenceEvidence) assert.match(pin.tag, /^relay-asr-qwen-alignment-retry:qwen3-(?:asr|forced-aligner)-0\.6b-[a-f0-9]{32}$/);
    else if (alignmentRetry) assert.match(pin.tag, /^relay-asr-qwen-diagnostics:qwen3-(?:asr|forced-aligner)-0\.6b-[a-f0-9]{32}$/);
    else {
      assert.match(pin.tag, /^relay-asr-legacy:qwen-(?:asr|aligner)-(?:06b|17b)-locked-20261130$/);
      assert.equal(pin.image_id, models[index].image);
    }
    return inspect(pin.tag, pin.image_id);
  });
  const context = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-qwen-diagnostics-'));
  const staged = [];
  try {
    for (const [file, contents] of Object.entries(buildFiles)) {
      const target = path.join(context, file);
      fs.writeFileSync(target, contents, { flag: 'wx' });
      staged.push(target);
    }
    for (const [index, model] of models.entries()) {
      const modelId = modelIds[index], memoryGiB = memoryLimits[index];
      const parent = parents[index], parentTag = pins[index].tag;
      const tag = `relay-asr-qwen-${overlay}:${modelId}-${randomUUID().replace(/-/g, '')}`;
      inspect(parentTag, parent.Id);
      cli(['build', '--network', 'none', '--pull=false', '--platform', 'linux/amd64',
        '--build-arg', `ASR_QWEN_PARENT_TAG=${parentTag}`, '--tag', tag, context], 180000);
      inspect(parentTag, parent.Id);
      const child = inspect(tag);
      const inherited = parent.RootFS.Layers;
      assert.notEqual(child.Id, parent.Id);
      assert.deepEqual(child.RootFS.Layers.slice(0, inherited.length), inherited);
      assert.equal(child.RootFS.Layers.length, inherited.length + 2);
      for (const key of ['Cmd', 'Entrypoint', 'Env', 'User', 'WorkingDir']) assert.deepEqual(child.Config[key], parent.Config[key]);
      assert.ok(child.Size > parent.Size && child.Size - parent.Size < 1024 * 1024);

      const verify = createCpuVerifier({ docker, image: child.Id, script: verificationScript, memoryGiB,
        timeoutMs: 180000, cliTimeoutMs: 20000 });
      const result = await verify();
      if (!result.success || !result.termination_confirmed || !result.container_removed || !result.cli_close_confirmed ||
          result.provider !== model.provider || result.repository !== model.expectedModel.repository || result.revision !== model.expectedModel.revision ||
          result.model_lock_sha256 !== model.expectedModel.sha256 || result.runtime_uid !== 10001 ||
          result.models_loaded !== (model.provider === 'qwen-asr' ? 2 : 1) || result.dtype !== 'bfloat16' ||
          result.ffmpeg_decode_verified !== true || result.stream_settings_verified !== true || result.worker_sha256_verified !== true ||
          result.inference_tested !== false) throw Error(`${modelId} CPU smoke failed: ${result.code || 'invalid_verification_output'}`);
      const cpu = { ...result };
      delete cpu.container_name;
      receipt.images.push({ model_id: modelId, image_id: child.Id, tag, parent_image_id: parent.Id,
        parent_tag: parentTag, inherited_layers: inherited, overlay_layers: child.RootFS.Layers.slice(inherited.length),
        added_bytes: child.Size - parent.Size, memory_limit_gib: memoryGiB, build_config_verified: true,
        parent_tag_rechecked: true, invalid_media_exit_verified: 20, cpu });
      console.error(`Verified offline CPU smoke for ${modelId}`);
    }
  } finally {
    for (const file of staged) fs.unlinkSync(file);
    fs.rmdirSync(context);
  }
  console.log(JSON.stringify({ verified_at_utc: new Date().toISOString(), ...receipt }, null, 2));
}

main().catch(error => {
  // Avoid exposing Docker output, container internals or absolute host paths.
  const message = error instanceof assert.AssertionError ? 'Qwen image evidence was inconsistent' : error.message;
  console.error(error.code ? 'Qwen diagnostic build or verification failed' : message);
  process.exitCode = 1;
});

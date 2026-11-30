'use strict';

// One-time lock acquisition. Normal preparation consumes the reviewed locks.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createSafeAssetPaths } = require('../provision-whisper-small/asset-paths');

const safe = createSafeAssetPaths(path.resolve(__dirname, '../../..'));
const target = filename => path.join(__dirname, filename);
const modelPins = {
  asr: ['Qwen3-ASR-0.6B', '5eb144179a02acc5e5ba31e748d22b0cf3e303b0'],
  aligner: ['Qwen3-ForcedAligner-0.6B', 'c7cbfc2048c462b0d63a45797104fc9db3ad62b7'],
};
const largeModelPin = ['Qwen3-ASR-1.7B', '7278e1e70fe206f11671096ffdd38061171dd6e5'];
const licenseUrl = 'https://www.apache.org/licenses/LICENSE-2.0.txt';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function retrieve(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw Error(`Metadata request failed for ${new URL(url).hostname} (HTTP ${response.status})`);
  return response;
}

async function readBounded(response, maximum) {
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maximum) throw Error('Metadata size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function acquireModel([name, revision], weightNames) {
  const repo = `Qwen/${name}`;
  const apiUrl = `https://huggingface.co/api/models/${repo}`;
  const tree = JSON.parse(await readBounded(await retrieve(`${apiUrl}/tree/${revision}`), 1024 ** 2));
  const info = JSON.parse(await readBounded(await retrieve(`${apiUrl}/revision/${revision}`), 1024 ** 2));
  if (info.sha !== revision || info.cardData?.license !== 'apache-2.0') throw Error('Unexpected model revision/license');
  const files = await Promise.all(tree.filter(entry => entry.path !== '.gitattributes').map(async entry => {
    if (entry.type !== 'file' || !/^[A-Za-z0-9_.-]+\.(?:json|txt|md|safetensors)$/.test(entry.path)) throw Error('Unexpected model tree entry');
    const url = `https://huggingface.co/${repo}/resolve/${revision}/${entry.path}`;
    if (entry.lfs) {
      if (!weightNames.includes(entry.path) || entry.lfs.size !== entry.size || !/^[a-f0-9]{64}$/.test(entry.lfs.oid)) throw Error('Unexpected LFS metadata');
      return { file: entry.path, url, size: entry.size, sha256: entry.lfs.oid, git_blob: entry.oid };
    }
    if (entry.size > 4 * 1024 ** 2 || entry.path.endsWith('.safetensors')) throw Error('Unexpected Git file size');
    const content = await readBounded(await retrieve(url), entry.size);
    const blob = createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
    if (content.length !== entry.size || blob !== entry.oid) throw Error('Git blob mismatch');
    if (entry.path === 'model.safetensors.index.json') {
      const indexed = [...new Set(Object.values(JSON.parse(content).weight_map))].sort();
      if (JSON.stringify(indexed) !== JSON.stringify([...weightNames].sort())) throw Error('Index points to different model shards');
    }
    return { file: entry.path, url, size: entry.size, sha256: sha256(content), git_blob: blob };
  }));
  if (weightNames.some(name => files.filter(entry => entry.file === name).length !== 1) ||
      (weightNames.length > 1 && !files.some(entry => entry.file === 'model.safetensors.index.json'))) throw Error('Missing model weights or shard index');
  return { repo, revision, license: 'apache-2.0', files };
}

async function models() {
  const license = await readBounded(await retrieve(licenseUrl), 64 * 1024);
  if (!license.toString().includes('Version 2.0, January 2004')) throw Error('Unexpected Apache license content');
  const result = {};
  for (const [role, pin] of Object.entries(modelPins)) result[role] = await acquireModel(pin, ['model.safetensors']);
  result.license = [{ file: 'Apache-2.0.txt', url: licenseUrl, size: license.length, sha256: sha256(license) }];
  await safe.writeFile(target('model.lock.json'), JSON.stringify(result, null, 2) + '\n');
}

async function largeModel() {
  const result = await acquireModel(largeModelPin, ['model-00001-of-00002.safetensors', 'model-00002-of-00002.safetensors']);
  await safe.writeFile(target('model-17b.lock.json'), JSON.stringify(result, null, 2) + '\n');
}

async function wheels() {
  const source = await fs.readFile(safe.assertPath(target('resolver.report.json')));
  const report = JSON.parse(source.toString().replace(/^\uFEFF/, ''));
  if (report.environment?.python_version !== '3.11' || report.environment?.platform_machine !== 'x86_64' || report.environment?.sys_platform !== 'linux') throw Error('Unexpected pip report platform');
  const files = [];
  for (let offset = 0; offset < report.install.length; offset += 8) {
    files.push(...await Promise.all(report.install.slice(offset, offset + 8).map(async entry => {
      const url = new URL(entry.download_info.url);
      const file = url.pathname.split('/').pop();
      const hash = entry.download_info.archive_info.hashes?.sha256;
      if (url.origin !== 'https://files.pythonhosted.org' || url.username || url.password || url.search || url.hash ||
          !/^[A-Za-z0-9_.-]+\.whl$/.test(file) || !/^[a-f0-9]{64}$/.test(hash)) throw Error('Unexpected wheel source');
      const response = await retrieve(url, { method: 'HEAD', redirect: 'error' });
      const size = Number(response.headers.get('content-length'));
      if (!Number.isSafeInteger(size) || size <= 0) throw Error('Missing wheel size');
      return { file, url: url.href, size, sha256: hash, package: entry.metadata.name, version: entry.metadata.version };
    })));
  }
  files.sort((left, right) => left.file.localeCompare(right.file, 'en'));
  await safe.writeFile(target('wheel.lock.json'), JSON.stringify({ source: 'PyPI pip binary-only dry-run report', resolver_report_sha256: sha256(source), target: 'CPython 3.11 Linux x86_64', files }, null, 2) + '\n');
}

async function main() {
  const operations = { models, wheels, 'model-17b': largeModel };
  const groups = process.argv.slice(2);
  if (!groups.length || groups.some(group => !Object.hasOwn(operations, group)) || new Set(groups).size !== groups.length) {
    throw Error('Choose models, wheels, and/or model-17b');
  }
  await Promise.all(groups.map(group => operations[group]()));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

'use strict';

// Shared by the trusted installer and the fixed-origin gateway. No npm config,
// DNS name, command, or upstream destination is supplied by the project.
const net = require('net');
const crypto = require('crypto');
const ORIGIN = 'https://registry.npmjs.org';
const NAME = '(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*';
const PACKAGE = new RegExp(`^${NAME}$`);
const LOCATION = new RegExp(`^node_modules/${NAME}(?:/node_modules/${NAME})*$`);
const TARBALL = /^\/(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*\/-\/[A-Za-z0-9_+.-]+[.]tgz$/;
function invalid() { throw new Error('registry-project-invalid'); }
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function registryPath(value) {
  if (typeof value !== 'string' || value.length > 2048 || !value.startsWith(ORIGIN + '/')) invalid();
  const path = value.slice(ORIGIN.length);
  // Percent escapes, dot segments, queries and all URL normalization are
  // deliberately excluded. Scoped npm tarballs use literal @scope/name.
  if (!TARBALL.test(path) || path.split('/').some(part => part === '.' || part === '..')) invalid();
  return path;
}
function gatewayOrigin(address, allowLoopback = false) {
  if (allowLoopback && address === '127.0.0.1') return 'http://127.0.0.1:8080';
  if (net.isIP(address) !== 4 || !/^(?:10\.|192[.]168[.]|172[.](?:1[6-9]|2\d|3[01])[.])/.test(address)) invalid();
  return `http://${address}:8080`;
}
function dependencyMaps(value) {
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    if (value[key] === undefined) continue;
    if (!object(value[key])) invalid();
    for (const [name, version] of Object.entries(value[key])) {
      // Restrict to npm semver ranges. npm aliases, tags, Git, paths and URLs
      // are intentionally unsupported in this first implementation.
      if (!PACKAGE.test(name) || typeof version !== 'string' || !version || version.length > 128 ||
          !/^[0-9v*^~<>=]/.test(version) || !/^[0-9A-Za-z.*+^~<>=| -]+$/.test(version)) invalid();
    }
  }
}
function parseMetadata(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 2 * 1024 ** 2) invalid();
  let value;
  try { value = JSON.parse(text); } catch { invalid(); }
  if (!object(value)) invalid();
  return value;
}
function prepareInstallation(packageText, lockText, address, { loopback = false } = {}) {
  const packageJson = parseMetadata(packageText), lock = parseMetadata(lockText);
  const origin = gatewayOrigin(address, loopback);
  if (packageJson.workspaces !== undefined || packageJson.overrides !== undefined ||
      packageJson.bundledDependencies !== undefined || packageJson.bundleDependencies !== undefined ||
      lock.lockfileVersion !== 3 || !object(lock.packages) || !object(lock.packages['']) ||
      lock.dependencies !== undefined || Object.keys(lock.packages).length > 2048) invalid();
  dependencyMaps(packageJson);
  const paths = new Map();
  for (const [location, item] of Object.entries(lock.packages)) {
    if (!object(item) || item.link !== undefined || item.inBundle || item.workspaces !== undefined ||
        item.bundledDependencies !== undefined || item.bundleDependencies !== undefined) invalid();
    dependencyMaps(item);
    if (!location) continue;
    if (!LOCATION.test(location) || typeof item.version !== 'string' ||
        !/^\d+[.]\d+[.]\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(item.version)) invalid();
    const path = registryPath(item.resolved);
    if (typeof item.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(item.integrity)) invalid();
    const digest = Buffer.from(item.integrity.slice(7), 'base64');
    if (digest.length !== 64 || digest.toString('base64') !== item.integrity.slice(7)) invalid();
    if (paths.has(path) && paths.get(path) !== item.integrity) invalid();
    paths.set(path, item.integrity);
    item.resolved = origin + path;
  }
  return {
    lockText: JSON.stringify(lock) + '\n',
    // Path allowlists contain no credentials or user selected hosts.
    paths: [...paths.keys()].sort(), origin,
    sourceLockSha256: crypto.createHash('sha256').update(lockText).digest('hex'),
  };
}
module.exports = { ORIGIN, registryPath, gatewayOrigin, prepareInstallation };

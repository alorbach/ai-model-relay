'use strict';
const assert = require('assert');
const { noExternalNamespace, cpuOnlyContainer, sanitizeEvidence } = require('../scripts/remotion-unix-socket-acceptance');
const observed = { interfaces: ['lo'], ipv4_routes: [], ipv6_route_interfaces: ['lo'],
  tcp: Array.from({ length: 32 }, () => ({ connected: false, code: 'ENETUNREACH' })),
  udp: Array.from({ length: 32 }, () => ({ response: false, code: 'ENETUNREACH' })),
  dns: Array.from({ length: 4 }, () => ({ resolved: false })) };
assert.strictEqual(noExternalNamespace(observed), true);
assert.strictEqual(noExternalNamespace({ ...observed, tcp: [] }), false, 'Missing probes are not evidence');
assert.strictEqual(noExternalNamespace({ ...observed, interfaces: ['eth0', 'lo'] }), false, 'Socket silence on a bridged interface does not establish isolation');
assert.strictEqual(noExternalNamespace({ ...observed, ipv4_routes: ['default route'] }), false);
assert.strictEqual(noExternalNamespace({ ...observed, ipv6_route_interfaces: ['eth0'] }), false);
assert.strictEqual(noExternalNamespace({ ...observed, tcp: observed.tcp.map((item, index) => index ? item : { connected: true }) }), false);
assert.strictEqual(noExternalNamespace({ ...observed, udp: observed.udp.map((item, index) => index ? item : { response: true }) }), false);
assert.strictEqual(noExternalNamespace({ ...observed, dns: observed.dns.map((item, index) => index ? item : { resolved: true }) }), false);
const image = 'sha256:' + 'a'.repeat(64);
const container = { Image: image, Config: { User: '10001:10001', Env: ['NVIDIA_VISIBLE_DEVICES=void'] },
  HostConfig: { Runtime: 'runc', NetworkMode: 'none', ReadonlyRootfs: true, Privileged: false,
    CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges=true'] } };
assert.strictEqual(cpuOnlyContainer(container, 'none', [image]), true);
for (const override of [{ Runtime: 'nvidia' }, { Privileged: true }, { DeviceRequests: [{}] }, { Devices: [{}] },
  { Binds: ['/host:/container'] }, { CapAdd: ['NET_RAW'] }, { PortBindings: { 8080: [] } }]) {
  assert.strictEqual(cpuOnlyContainer({ ...container, HostConfig: { ...container.HostConfig, ...override } }, 'none', [image]), false);
}
assert.strictEqual(cpuOnlyContainer({ ...container, Config: { ...container.Config, Env: ['NVIDIA_VISIBLE_DEVICES=all'] } }, 'none', [image]), false);
const redacted = sanitizeEvidence({ note: 'host 192.168.65.254; gateway 172.17.0.2; private 10.0.0.1; fixture 127.0.0.1',
  topology: [{ NetworkSettings: { Networks: { bridge: { IPAddress: '172.17.0.2', MacAddress: 'sensitive-unused-inventory' } } } }],
  base: { Id: image, RepoDigests: ['public-registry/image@sha256:test'], GraphDriver: { privateFilesystemPath: true } } });
assert.ok(!JSON.stringify(redacted).includes('192.168.65.254'));
assert.ok(!JSON.stringify(redacted).includes('172.17.0.2'));
assert.ok(!JSON.stringify(redacted).includes('10.0.0.1'));
assert.ok(!JSON.stringify(redacted).includes('MacAddress'));
assert.ok(redacted.note.includes('127.0.0.1'));
assert.strictEqual(redacted.base.GraphDriver, undefined);
console.log('Unix socket acceptance evidence rejects missing probes, bridged/routed namespaces and GPU/privilege/mount expansion.');

'use strict';
const assert = require('assert');
const { classifyProbe, summarizeProbes, validFixtureReadiness, daemonMutationUncertain } = require('../scripts/remotion-registry-network-acceptance');

assert.strictEqual(classifyProbe('tcp', { connected: false, code: 'ECONNREFUSED' }), 'connection_refused_no_isolation_proof');
assert.strictEqual(classifyProbe('tcp', { connected: false, code: 'ETIMEDOUT' }), 'timeout_or_error_inconclusive');
assert.strictEqual(classifyProbe('tcp', { connected: false, code: 'ENETUNREACH' }), 'route_or_address_error');
assert.strictEqual(classifyProbe('tcp', { connected: true }), 'connection_established');
assert.strictEqual(classifyProbe('udp', { response: false, send_accepted: true }), 'send_accepted_no_response_inconclusive');
assert.strictEqual(classifyProbe('udp', { response: true }), 'response_received');
assert.strictEqual(classifyProbe('dns', { resolved: false, code: 'ECONNREFUSED' }), 'resolution_failed_no_egress_proof');
assert.strictEqual(classifyProbe('dns', { resolved: true }), 'resolution_succeeded');
assert.deepStrictEqual(summarizeProbes({ tcp: [{ connected: false, code: 'ECONNREFUSED' }, { connected: false, code: 'ECONNREFUSED' }], udp: [], dns: [] }),
  { tcp: { connection_refused_no_isolation_proof: 2 }, udp: {}, dns: {} });

const readiness = [53, 80, 443, 19999].flatMap(port => ['tcp', 'udp'].map(kind => ({ kind, port, address: '0.0.0.0', family: 'IPv4' })));
assert.strictEqual(validFixtureReadiness(readiness), true);
for (const value of [null, {}, [], readiness.slice(1), [...readiness.slice(1), readiness[1]], readiness.map((item, index) => index ? item : { ...item, address: '127.0.0.1' }),
  readiness.map((item, index) => index ? item : { ...item, port: 20000 }), readiness.map((item, index) => index ? item : { ...item, family: 'IPv6' })]) {
  assert.strictEqual(validFixtureReadiness(value), false);
}
for (const args of [['container', 'create'], ['container', 'start'], ['container', 'exec'], ['container', 'rm'], ['container', 'stop'],
  ['network', 'create'], ['network', 'connect'], ['network', 'rm'], ['image', 'pull'], ['build']]) {
  for (const reason of ['timeout', 'cancelled', 'spawn_error', 'output_limit', 'cleanup_exec_close_unconfirmed']) assert.strictEqual(daemonMutationUncertain(args, reason, true), true, args.join(' '));
  assert.strictEqual(daemonMutationUncertain(args, '', false), true, args.join(' '));
  assert.strictEqual(daemonMutationUncertain(args, '', true), false, args.join(' '));
}
for (const args of [['version'], ['container', 'inspect'], ['network', 'ls']]) assert.strictEqual(daemonMutationUncertain(args, 'timeout', true), false);
console.log('Network evidence classifications, listener bind readiness and all mutating Docker interruption uncertainty tests passed.');

'use strict';
const assert = require('assert');
const { EventEmitter } = require('events');
const { Readable, PassThrough } = require('stream');
const { createAsrSandbox, validateAsrSettings, parseResult, MAX_INPUT_BYTES } = require('../src/asr-sandbox');
const imageId = `sha256:${'a'.repeat(64)}`;
const transcript = { text: 'Hallo Welt', language: 'de', duration: 2, words: [{ word: 'Hallo', start: 0, end: 0.7 }, { word: 'Welt', start: 0.8, end: 1.7 }], segments: [{ text: 'Hallo Welt', start: 0, end: 1.7 }] };
function fixture(behavior = {}) {
  const calls = [];
  const worker = createAsrSandbox({ enabled: true, legacyContract: behavior.legacyContract === true, dockerExecutable: process.execPath, imageId, timeoutMs: 300, platform: 'linux', spawn(command, args, options) {
    const call = { command, args, options, input: [] };
    calls.push(call);
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdin.resume(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.stdin.on('data', chunk => call.input.push(Buffer.from(chunk)));
    child.kill = () => { if (!behavior.noClose) process.nextTick(() => child.emit('close', -1)); return true; };
    const verb = args[3];
    const finish = (output, code = 0) => { if (output) child.stdout.write(output); child.stdout.end(); child.stderr.end(); child.emit('close', code); };
    process.nextTick(() => {
      if (verb === 'create') finish(behavior.createFail ? '' : 'a'.repeat(64), behavior.createFail ? 1 : 0);
      else if (verb === 'start') {
        if (!behavior.hang) child.stdin.once('finish', () => finish(behavior.output ?? JSON.stringify(transcript)));
      } else if (verb === 'inspect') finish(JSON.stringify({ Running: false, Status: 'exited', ExitCode: behavior.exitCode ?? 0, OOMKilled: behavior.oom ?? false }));
      else if (verb === 'rm') finish(behavior.cleanupFail ? '' : args.at(-1), behavior.cleanupFail ? 1 : 0);
      else if (verb === 'ls') finish(behavior.cleanupFail ? 'remaining-container' : '');
      else finish('', 1);
    });
    return child;
  } });
  return { worker, calls };
}
(async () => {
  assert.strictEqual(createAsrSandbox().availability().operational, false);
  assert.strictEqual(createAsrSandbox().availability().configured, false);
  let result = await createAsrSandbox().run({}, {}, Readable.from('audio'));
  assert.strictEqual(result.code, 'asr_operator_configuration_required');
  for (const invalid of [null, [], { language: 'de-DE' }, { language: 2 }, { model: 'evil' }, { device: 'cpu' }, { allow_download: true }]) assert.strictEqual(validateAsrSettings(invalid), null);
  assert.deepStrictEqual(validateAsrSettings({}), { language: null });
  assert.throws(() => parseResult(Buffer.from(JSON.stringify({ ...transcript, words: [{ word: 'bad', start: -1, end: 1 }] }))));
  assert.throws(() => parseResult(Buffer.from(JSON.stringify({ ...transcript, words: [] }))));
  assert.throws(() => parseResult(Buffer.from(JSON.stringify({ ...transcript, segments: [] }))));
  assert.throws(() => parseResult(Buffer.from(JSON.stringify({ ...transcript, duration: 601 }))));

  let { worker, calls } = fixture();
  result = await worker.run({ language: 'de' }, {}, Readable.from('fake PCM for fake container'));
  assert.strictEqual(result.success, true);
  assert.deepStrictEqual(result.words, transcript.words);
  assert.strictEqual(result.srt, '1\n00:00:00,000 --> 00:00:01,700\nHallo Welt\n');
  assert.strictEqual(worker.availability().operational, false);
  const create = calls.find(call => call.args[3] === 'create');
  for (const value of ['--network', 'none', '--read-only', '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--gpus', 'device=0', '--pull', 'never', '--memory-swap', '6g']) assert(create.args.includes(value));
  assert(!create.args.some(value => ['-v', '--volume', '--mount', '--privileged'].includes(value)));
  assert.strictEqual(create.options.shell, false);
  assert.strictEqual(create.options.env.DOCKER_HOST, undefined);
  assert.strictEqual(create.options.env.HF_TOKEN, undefined);
  assert.strictEqual(create.options.env.DOCKER_CONFIG, '/nonexistent');
  assert.strictEqual(create.args[1], 'unix:///var/run/docker.sock');
  assert(calls.some(call => call.args[3] === 'rm'));
  assert(create.args.includes('RELAY_ASR_SETTINGS={"language":"de"}'));
  assert.strictEqual(Buffer.concat(calls.find(call => call.args[3] === 'start').input).toString(), 'fake PCM for fake container');

  for (const reference_text of ['secret alignment transcript \u00e4\u6587\ud83d\ude00', '\u6587'.repeat(65536)]) {
    ({ worker, calls } = fixture({ legacyContract: true }));
    result = await worker.run({ language: 'de-DE', reference_text }, {}, Readable.from([Buffer.from('chunk1'), Buffer.from('chunk2')]));
    assert.strictEqual(result.success, true);
    // Docker inspect/configuration and error/result objects never contain the
    // reference; only the stdin frame carries its bounded UTF-8 JSON bytes.
    for (const call of calls) {
      assert(!JSON.stringify([call.args, call.options]).includes(reference_text));
      assert(!call.args.some(arg => arg.startsWith('RELAY_ASR_SETTINGS=')));
    }
    assert(!JSON.stringify(result).includes(reference_text));
    const wire = Buffer.concat(calls.find(call => call.args[3] === 'start').input);
    const length = wire.readUInt32BE(0);
    assert.deepStrictEqual(JSON.parse(wire.subarray(4, 4 + length).toString()), { language: 'de-DE', reference_text });
    assert.strictEqual(wire.subarray(4 + length).toString(), 'chunk1chunk2');
  }

  ({ worker, calls } = fixture({ legacyContract: true }));
  result = await worker.run({ reference_text: 'x'.repeat(65537) }, {}, Readable.from('audio'));
  assert.strictEqual(result.code, 'asr_payload_invalid');
  assert.strictEqual(calls.length, 0);

  // The prefix is additional bounded metadata; media keeps its own hard limit.
  ({ worker, calls } = fixture({ legacyContract: true }));
  result = await worker.run({ reference_text: '\u6587'.repeat(65536) }, {}, Readable.from(Buffer.alloc(MAX_INPUT_BYTES + 1)));
  assert.strictEqual(result.code, 'asr_input_limit');

  for (const behavior of [{ output: '{' }, { exitCode: 1 }, { oom: true }, { createFail: true }]) {
    ({ worker, calls } = fixture(behavior));
    result = await worker.run({}, {}, Readable.from('audio'));
    assert.strictEqual(result.success, false);
    assert(!Object.hasOwn(result, 'text'));
    assert(calls.some(call => call.args[3] === 'rm'));
  }
  ({ worker, calls } = fixture({ hang: true }));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  result = await worker.run({}, { signal: controller.signal }, Readable.from('audio'));
  assert.strictEqual(result.code, 'asr_cancelled');
  assert(calls.some(call => call.args[3] === 'rm'));

  ({ worker, calls } = fixture({ hang: true }));
  result = await worker.run({}, {}, Readable.from('audio'));
  assert.strictEqual(result.code, 'asr_timeout');
  assert(calls.some(call => call.args[3] === 'rm'));

  // A killed CLI may still perform a delayed create; daemon absence alone is
  // insufficient when that client never confirms close.
  ({ worker, calls } = fixture({ hang: true, noClose: true }));
  result = await worker.run({}, {}, Readable.from('audio'));
  assert.strictEqual(result.code, 'asr_termination_unconfirmed');
  assert.strictEqual(result.termination_confirmed, false);
  assert.strictEqual(worker.availability().quarantined, true);

  ({ worker, calls } = fixture({ cleanupFail: true }));
  result = await worker.run({}, {}, Readable.from('audio'));
  assert.strictEqual(result.code, 'asr_termination_unconfirmed');
  assert.strictEqual(result.termination_confirmed, false);
  assert.strictEqual(worker.availability().quarantined, true);
  const count = calls.length;
  assert.strictEqual((await worker.run({}, {}, Readable.from('audio'))).success, false);
  assert.strictEqual(calls.length, count);

  ({ worker, calls } = fixture());
  result = await worker.run({}, {}, Readable.from(Buffer.alloc(MAX_INPUT_BYTES + 1)));
  assert.strictEqual(result.code, 'asr_input_limit');
  assert(calls.some(call => call.args[3] === 'rm'));
  // Character count is below the byte limit, but UTF-8 wire bytes exceed it.
  ({ worker, calls } = fixture());
  result = await worker.run({}, {}, Readable.from(['\u20ac'.repeat(Math.floor(MAX_INPUT_BYTES / 3) + 1)]));
  assert.strictEqual(result.code, 'asr_input_limit');
  assert(calls.some(call => call.args[3] === 'rm'));
  console.log('asr sandbox tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });

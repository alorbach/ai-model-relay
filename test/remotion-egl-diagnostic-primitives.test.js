'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { probeMesaEgl } = require('../sandbox/remotion-d3d12/probe.cjs');
const { EGL_INITIALIZE_HELPER, FIXED_PROGRAMS, FIXED_LIMITS, projectInitializeDetail,
  projectFixedCheck, projectDiagnosticChecks } = require('../sandbox/remotion-d3d12/egl-diagnostic-primitives.cjs');

test('diagnostic definitions are fixed and loading the module starts nothing', () => {
  assert.ok(Object.isFrozen(FIXED_PROGRAMS));
  assert.deepEqual(FIXED_PROGRAMS.map(item => item.id), ['dxg', 'egl_dispatch', 'egl_mesa', 'gallium_swrast', 'gallium_d3d12', 'dxcore', 'd3d12', 'd3d12core', 'nvidia_umd']);
  assert.deepEqual(FIXED_LIMITS, { executable: '/usr/bin/python3', timeout_ms: 3000, max_output_bytes: 1024, kill_signal: 'SIGKILL' });
  assert.match(FIXED_PROGRAMS[0].program, /os\.open\("\/dev\/dxg", os\.O_RDWR/);
  assert.ok(FIXED_PROGRAMS.slice(1).every(item => /ctypes\.CDLL\("\/usr\/lib\//.test(item.program)));
  assert.ok(FIXED_PROGRAMS.every(item => !/subprocess|shell=True|sys\.argv/.test(item.program)));
  assert.ok(require('../package.json').build.files.includes('sandbox/remotion-d3d12/egl-diagnostic-primitives.cjs'));
});

test('initialization projection accepts only the allowlisted shape', () => {
  assert.deepEqual(projectInitializeDetail({ result: 'ok' }), { result: 'ok' });
  assert.deepEqual(projectInitializeDetail({ result: 'egl_false', egl_error: 'not_initialized' }),
    { result: 'egl_false', egl_error: 'not_initialized' });
  assert.deepEqual(projectInitializeDetail({ result: 'call_exception' }), { result: 'call_exception' });
  for (const value of [null, [], {}, { result: 'ok', private_path: '/private' },
    { result: 'egl_false', egl_error: 'raw secret' }, { result: 'call_exception', raw: 'secret' },
    Object.assign(Object.create({ result: 'ok' }), { extra: 'private' })]) {
    assert.equal(projectInitializeDetail(value), null);
  }
});

test('fixed child projection rejects extra, malformed, large and cross-category output', () => {
  assert.deepEqual(projectFixedCheck('dxg', '{"outcome":"opened"}'), { outcome: 'opened' });
  assert.deepEqual(projectFixedCheck('dxcore', '{"outcome":"missing_or_dependency"}'), { outcome: 'missing_or_dependency' });
  for (const [id, output] of [['dxg', '{"outcome":"loaded"}'], ['dxcore', '{"outcome":"opened"}'],
    ['unapproved', '{"outcome":"loaded"}'], ['dxg', '{"outcome":"opened","raw":"/private"}'],
    ['dxg', 'not json'], ['dxg', JSON.stringify({ outcome: 'opened', x: 'x'.repeat(1024) })]]) {
    assert.equal(projectFixedCheck(id, output), null);
  }
});

test('aggregate diagnostics require every fixed role with allowlisted outcomes', () => {
  const checks = Object.fromEntries(FIXED_PROGRAMS.map(({ id }) => [id, id === 'dxg' ? 'opened' : 'loaded']));
  assert.deepEqual(projectDiagnosticChecks(checks), checks);
  assert.equal(projectDiagnosticChecks({ ...checks, dxg: 'loaded' }), null);
  assert.equal(projectDiagnosticChecks({ ...checks, dxcore: '/private/file' }), null);
  assert.equal(projectDiagnosticChecks({ ...checks, extra: 'loaded' }), null);
  const missing = { ...checks }; delete missing.dxcore;
  assert.equal(projectDiagnosticChecks(missing), null);
});

const python = process.env.RELAY_EGL_TEST_PYTHON;
const requirePython = process.env.RELAY_EGL_REQUIRE_PYTHON === '1' || process.env.CI === 'true';
const skipPython = !python && !requirePython;

test('required EGL Python interpreter is configured', { skip: !requirePython }, () => {
  assert.ok(python, 'RELAY_EGL_TEST_PYTHON must be set in CI');
});

test('CI fails when the required EGL Python interpreter is absent', () => {
  const env = { ...process.env, RELAY_EGL_REQUIRE_PYTHON: '1' };
  delete env.RELAY_EGL_TEST_PYTHON;
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath,
    ['--test', '--test-name-pattern=^required EGL Python interpreter is configured$', __filename],
    { env, encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false });
  assert.equal(result.error, undefined);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /RELAY_EGL_TEST_PYTHON must be set in CI/);
});

test('test and release workflows require their configured Python interpreter', () => {
  for (const [file, step] of [['ci.yml', 'Run full test suite'], ['release.yml', 'Run tests']]) {
    const yaml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', file), 'utf8');
    const setup = yaml.match(/ {6}- name: Setup EGL fixture Python\r?\n([\s\S]*?)(?= {6}- name:|$)/);
    assert.ok(setup, `${file} must set up Python`);
    assert.match(setup[1], /id: egl_python/);
    assert.match(setup[1], /uses: actions\/setup-python@v5/);
    assert.match(setup[1], /python-version: '3\.12'/);
    const section = yaml.match(new RegExp(` {6}- name: ${step}\\r?\\n([\\s\\S]*?)(?= {6}- name:|$)`));
    assert.ok(section, `${file} test step is missing`);
    assert.match(section[1], /RELAY_EGL_TEST_PYTHON: \$\{\{ steps\.egl_python\.outputs\.python-path \}\}/);
    assert.match(section[1], /RELAY_EGL_REQUIRE_PYTHON: '1'/);
  }
});

function runPython(program) {
  assert.ok(python, 'RELAY_EGL_TEST_PYTHON must be set in CI');
  const result = spawnSync(python, ['-I', '-c', program], { encoding: 'utf8', timeout: 5000,
    maxBuffer: 4096, windowsHide: true, shell: false });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, 'pure mocked Python fixture failed');
  return JSON.parse(result.stdout);
}

test('same-thread EGL error is read exactly once, immediately after failure', { skip: skipPython }, () => {
  const result = runPython(`${EGL_INITIALIZE_HELPER}\n` + String.raw`
import json
rows = []
for code in (0x3001, 0x3008, 0x3002, 0x3003, 0x3000, 0xBEEF):
    calls = []
    def initialize(display, major, minor):
        calls.append("initialize")
        return 0
    def get_error():
        calls.append("get_error")
        return code
    rows.append({"detail": initialize_with_diagnostic(initialize, get_error, 1), "calls": calls})
def fail(*args):
    raise RuntimeError("private path must not escape")
rows.append({"detail": initialize_with_diagnostic(fail, fail, 1)})
calls = []
def success(*args):
    calls.append("initialize")
    return 1
def forbidden():
    calls.append("get_error")
    raise RuntimeError("must not be called")
rows.append({"detail": initialize_with_diagnostic(success, forbidden, 1), "calls": calls})
def no_error(*args):
    return 0
rows.append({"detail": initialize_with_diagnostic(no_error, fail, 1)})
print(json.dumps(rows))
`);
  assert.deepEqual(result.map(row => row.detail.egl_error),
    ['not_initialized', 'bad_display', 'bad_access', 'bad_alloc', 'success_unexpected', 'other', undefined, undefined, 'unavailable']);
  assert.ok(result.slice(0, 6).every(row => JSON.stringify(row.calls) === '["initialize","get_error"]'));
  assert.deepEqual(result[6].detail, { result: 'call_exception' });
  assert.deepEqual(result[7], { detail: { result: 'ok' }, calls: ['initialize'] });
  assert.deepEqual(result[8].detail, { result: 'egl_false', egl_error: 'unavailable' });
  assert.ok(!JSON.stringify(result).includes('private'));
});

test('the assembled EGL program parses in Python without executing device or EGL calls', { skip: skipPython }, () => {
  assert.ok(python, 'RELAY_EGL_TEST_PYTHON must be set in CI');
  let observed = false;
  const outcome = probeMesaEgl((executable, args) => {
    observed = true;
    const result = spawnSync(python, ['-I', '-c', `import ast; ast.parse(${JSON.stringify(args[2])})`],
      { encoding: 'utf8', timeout: 5000, windowsHide: true, shell: false });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, 'assembled Python source did not parse');
    return { status: 0, stdout: JSON.stringify({ stage: 'initialize', outcome: 'error',
      initialize: { result: 'egl_false', egl_error: 'not_initialized' } }) };
  });
  assert.equal(observed, true);
  assert.deepEqual(outcome.initialize, { result: 'egl_false', egl_error: 'not_initialized' });
});

test('device and loader programs emit categories with all OS calls mocked', { skip: skipPython }, () => {
  const device = FIXED_PROGRAMS.find(item => item.id === 'dxg').program;
  for (const [prelude, expected] of [
    ['os.open=lambda path,flags: 123; os.close=lambda fd: None', 'opened'],
    ['def nope(*args): raise OSError(errno.EACCES,"/private");\nos.open=nope', 'denied'],
    ['def nope(*args): raise OSError(errno.ENOENT,"/private");\nos.open=nope', 'missing'],
    ['os.open=lambda path,flags: 123\ndef nope(*args): raise OSError(errno.EIO,"/private")\nos.close=nope', 'error'],
  ]) {
    const result = runPython(`import os,errno,json\n${prelude}\nexec(${JSON.stringify(device)})`);
    assert.deepEqual(result, { outcome: expected });
  }
  const library = FIXED_PROGRAMS.find(item => item.id === 'dxcore').program;
  for (const [message, expected] of [['missing.so: cannot open shared object file: No such file or directory', 'missing_or_dependency'],
    ['undefined symbol: SECRET', 'missing_symbol'], ['wrong ELF class: ELFCLASS32', 'abi_mismatch'],
    ['Permission denied: /private', 'denied'], ['other private failure', 'error']]) {
    const fake = `def fake(*args,**kwargs): raise OSError(${JSON.stringify(message)})\nctypes.CDLL=fake`;
    const result = runPython(`import ctypes,os,json\nos.RTLD_NOW=2;os.RTLD_LOCAL=0\n${fake}\nexec(${JSON.stringify(library)})`);
    assert.deepEqual(result, { outcome: expected });
    assert.ok(!JSON.stringify(result).includes('private'));
  }
});

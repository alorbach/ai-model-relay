'use strict';

// Diagnostic source only. This module starts no subprocess and accesses no GPU.
// Integration must execute each fixed program only inside the existing,
// server-owned JobManager reservation and verified D3D12 container boundary.

// Include this function in the *same* Python process/thread that calls the
// existing eglInitialize. get_error must be bound before initialization: EGL
// error state is thread-local and eglGetError consumes it.
const EGL_INITIALIZE_HELPER = String.raw`
def initialize_with_diagnostic(initialize, get_error, display):
    try:
        initialized = bool(initialize(display, None, None))
    except Exception:
        return {"result": "call_exception"}
    if initialized:
        return {"result": "ok"}
    try:
        code = get_error()
    except Exception:
        return {"result": "egl_false", "egl_error": "unavailable"}
    errors = {
        0x3000: "success_unexpected", 0x3001: "not_initialized",
        0x3002: "bad_access", 0x3003: "bad_alloc", 0x3008: "bad_display",
        0x3009: "bad_match", 0x300c: "bad_parameter",
    }
    return {"result": "egl_false", "egl_error": errors.get(code, "other")}
`;

const DEVICE_PROGRAM = String.raw`
import errno, json, os
outcome = "error"
try:
    fd = os.open("/dev/dxg", os.O_RDWR | getattr(os, "O_CLOEXEC", 0))
except OSError as error:
    if error.errno in (errno.EACCES, errno.EPERM):
        outcome = "denied"
    elif error.errno in (errno.ENOENT, errno.ENODEV, errno.ENXIO):
        outcome = "missing"
else:
    try:
        os.close(fd)
    except OSError:
        outcome = "error"
    else:
        outcome = "opened"
print(json.dumps({"outcome": outcome}), flush=True)
`;

// These paths are fixed to the reviewed Build45 driver snapshot; a different
// image or driver requires new source/image pins and review. Each program is
// run in a *separate* child so dlopen does not change the main EGL process.
const LIBRARIES = Object.freeze({
  egl_dispatch: '/usr/lib/x86_64-linux-gnu/libEGL.so.1',
  egl_mesa: '/usr/lib/x86_64-linux-gnu/libEGL_mesa.so.0',
  gallium_swrast: '/usr/lib/x86_64-linux-gnu/dri/swrast_dri.so',
  gallium_d3d12: '/usr/lib/x86_64-linux-gnu/dri/d3d12_dri.so',
  dxcore: '/usr/lib/wsl/lib/libdxcore.so',
  d3d12: '/usr/lib/wsl/lib/libd3d12.so',
  d3d12core: '/usr/lib/wsl/lib/libd3d12core.so',
  nvidia_umd: '/usr/lib/wsl/drivers/nv_dispi.inf_amd64_da865124972e1f80/libnvwgf2umx.so',
});

function fixedLibraryProgram(path) {
  // Only called at module construction with the compile-time literal map.
  return String.raw`
import ctypes, json, os
outcome = "error"
try:
    ctypes.CDLL(${JSON.stringify(path)}, mode=os.RTLD_NOW | os.RTLD_LOCAL)
    outcome = "loaded"
except OSError as error:
    message = str(error).lower()
    if "permission denied" in message or "operation not permitted" in message:
        outcome = "denied"
    elif "undefined symbol" in message:
        outcome = "missing_symbol"
    elif "wrong elf class" in message or "invalid elf header" in message or ("version " in message and "not found" in message):
        outcome = "abi_mismatch"
    elif "no such file or directory" in message:
        outcome = "missing_or_dependency"
print(json.dumps({"outcome": outcome}), flush=True)
`;
}

const FIXED_PROGRAMS = Object.freeze([
  Object.freeze({ id: 'dxg', program: DEVICE_PROGRAM }),
  ...Object.entries(LIBRARIES).map(([id, path]) => Object.freeze({ id, program: fixedLibraryProgram(path) })),
]);
const FIXED_LIMITS = Object.freeze({ executable: '/usr/bin/python3', timeout_ms: 3000, max_output_bytes: 1024, kill_signal: 'SIGKILL' });

const INITIALIZE_ERRORS = Object.freeze([
  'success_unexpected', 'not_initialized', 'bad_access', 'bad_alloc', 'bad_display',
  'bad_match', 'bad_parameter', 'other', 'unavailable',
]);
const CHECK_OUTCOMES = Object.freeze({
  dxg: Object.freeze(['opened', 'denied', 'missing', 'error']),
  library: Object.freeze(['loaded', 'denied', 'missing_symbol', 'abi_mismatch', 'missing_or_dependency', 'error']),
});
const PROCESS_OUTCOMES = Object.freeze(['timeout', 'process_error', 'invalid']);

function projectInitializeDetail(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object' || !Object.hasOwn(value, 'result')) return null;
  const keys = Object.keys(value);
  if (value.result === 'ok' || value.result === 'call_exception') {
    return keys.length === 1 ? Object.freeze({ result: value.result }) : null;
  }
  if (value.result === 'egl_false' && keys.length === 2 && keys.includes('egl_error') && INITIALIZE_ERRORS.includes(value.egl_error)) {
    return Object.freeze({ result: 'egl_false', egl_error: value.egl_error });
  }
  return null;
}

// `stdout` is bounded by the future caller. No stderr, paths, library names,
// exception text, adapter identifiers or arbitrary fields are returned.
function projectFixedCheck(id, stdout) {
  if (!FIXED_PROGRAMS.some(item => item.id === id) || typeof stdout !== 'string' || Buffer.byteLength(stdout) > 1024) return null;
  try {
    const value = JSON.parse(stdout);
    const allowed = id === 'dxg' ? CHECK_OUTCOMES.dxg : CHECK_OUTCOMES.library;
    if (!value || Array.isArray(value) || typeof value !== 'object' || Object.keys(value).length !== 1 ||
        !Object.hasOwn(value, 'outcome') || !allowed.includes(value.outcome)) return null;
    return Object.freeze({ outcome: value.outcome });
  } catch { return null; }
}

function projectDiagnosticChecks(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object' || Object.keys(value).length !== FIXED_PROGRAMS.length) return null;
  const result = {};
  for (const { id } of FIXED_PROGRAMS) {
    const allowed = id === 'dxg' ? CHECK_OUTCOMES.dxg : CHECK_OUTCOMES.library;
    if (!Object.hasOwn(value, id) || ![...allowed, ...PROCESS_OUTCOMES].includes(value[id])) return null;
    result[id] = value[id];
  }
  return Object.freeze(result);
}

module.exports = Object.freeze({ EGL_INITIALIZE_HELPER, FIXED_PROGRAMS, FIXED_LIMITS, projectInitializeDetail,
  projectFixedCheck, projectDiagnosticChecks });

'use strict';

const { projectInitializeDetail, projectDiagnosticChecks } = require('../sandbox/remotion-d3d12/egl-diagnostic-primitives.cjs');

const OPERATOR_REMOTION_GPU_PROBE_ENV = 'AI_MODEL_RELAY_OPERATOR_REMOTION_GPU_PROBE_ONCE';
const D3D12_QUEUE_EVIDENCE = Object.freeze({ execution_scope: 'relay_queue_shared_gpu', host_exclusivity: 'unverified' });
const D3D12_CAPACITY_TIMING = Object.freeze({
  windowMs: 5000, queryMs: 3000, closeGraceMs: 1000, retryDelayMs: 1000, minRetryBudgetMs: 1000,
});
const D3D12_CAPACITY_REASONS = Object.freeze([
  'sufficient', 'insufficient', 'timeout', 'stale', 'nonzero', 'adapter', 'parse', 'unavailable', 'cancelled',
]);
const RENDERER_STAGES = ['docker_worker', 'worker_boundary', 'mesa_egl', 'load_browser', 'open_browser',
  'pre_render', 'render', 'post_render', 'verify_worker_output', 'close_browser', 'complete'];
const RENDERER_STEPS = ['cdp_gpu', 'cdp_command_line', 'page_open', 'webgl', 'page_close', 'complete'];
const RENDERERS = ['nvidia_d3d12', 'other_d3d12', 'other_nvidia', 'swiftshader', 'llvmpipe', 'software', 'other', 'unavailable'];
const WEBGL_RENDERERS = [...RENDERERS, 'context_unavailable'];
const FEATURES = ['enabled', 'disabled', 'software', 'other', 'unavailable'];
const RENDERER_CHECK_FIELDS = {
  cdp: RENDERERS, webgl: WEBGL_RENDERERS, webgl2: WEBGL_RENDERERS, webgl_feature: FEATURES, webgl2_feature: FEATURES,
  flags: ['expected', 'unexpected', 'unavailable'], readback: ['passed', 'mismatch', 'unavailable'],
};
const EGL_STAGES = ['process', 'libraries', 'display', 'initialize', 'bind_api', 'choose_config', 'surface', 'context', 'make_current',
  'renderer', 'readback', 'cleanup', 'complete'];
const EGL_RENDERERS = ['nvidia_d3d12', 'other_d3d12', 'software', 'other', 'unavailable'];

function projectRendererStep(value) {
  if (!RENDERER_STEPS.includes(value?.step)) return null;
  const result = { step: value.step };
  for (const [field, values] of Object.entries(RENDERER_CHECK_FIELDS)) {
    if (values.includes(value[field])) result[field] = value[field];
  }
  return Object.freeze(result);
}

function projectD3D12RendererCheck(value) {
  if (!RENDERER_STAGES.includes(value?.stage) || !['passed', 'rejected', 'error'].includes(value.outcome)) return null;
  const before = projectRendererStep(value.before);
  const after = projectRendererStep(value.after);
  const egl = projectMesaEglCheck(value.egl);
  return Object.freeze({ stage: value.stage, outcome: value.outcome,
    ...(egl ? { egl } : {}), ...(before ? { before } : {}), ...(after ? { after } : {}) });
}

function projectMesaEglCheck(value) {
  if (!EGL_STAGES.includes(value?.stage) || !['passed', 'rejected', 'error', 'timeout'].includes(value.outcome)) return null;
  const { stage, outcome, renderer, readback } = value;
  let initialize = projectInitializeDetail(value.initialize);
  if (initialize && (initialize.result === 'ok'
    ? !['bind_api', 'choose_config', 'surface', 'context', 'make_current', 'renderer', 'readback', 'cleanup', 'complete'].includes(stage)
    : stage !== 'initialize' || outcome !== 'error')) initialize = null;
  const checks = stage === 'initialize' && outcome === 'error' && initialize && initialize.result !== 'ok'
    ? projectDiagnosticChecks(value.checks) : null;
  return Object.freeze({ stage, outcome, ...(EGL_RENDERERS.includes(renderer) ? { renderer } : {}),
    ...(RENDERER_CHECK_FIELDS.readback.includes(readback) ? { readback } : {}),
    ...(initialize ? { initialize } : {}), ...(checks ? { checks } : {}) });
}

function operatorRemotionProbeMode(value) {
  if (value === 'd3d12' || value === 'd3d12-surfaceless' || value === 'd3d12-mesa25') return value;
  return value === '1';
}

module.exports = { OPERATOR_REMOTION_GPU_PROBE_ENV, operatorRemotionProbeMode, D3D12_QUEUE_EVIDENCE,
  D3D12_CAPACITY_TIMING, D3D12_CAPACITY_REASONS, projectD3D12RendererCheck };

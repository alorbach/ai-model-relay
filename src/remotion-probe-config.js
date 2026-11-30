'use strict';

const OPERATOR_REMOTION_GPU_PROBE_ENV = 'AI_MODEL_RELAY_OPERATOR_REMOTION_GPU_PROBE_ONCE';
const D3D12_QUEUE_EVIDENCE = Object.freeze({ execution_scope: 'relay_queue_shared_gpu', host_exclusivity: 'unverified' });
const D3D12_CAPACITY_TIMING = Object.freeze({
  windowMs: 5000, queryMs: 3000, closeGraceMs: 1000, retryDelayMs: 1000, minRetryBudgetMs: 1000,
});
const D3D12_CAPACITY_REASONS = Object.freeze([
  'sufficient', 'insufficient', 'timeout', 'stale', 'nonzero', 'adapter', 'parse', 'unavailable', 'cancelled',
]);
const RENDERER_STAGES = ['docker_worker', 'worker_boundary', 'load_browser', 'open_browser',
  'pre_render', 'render', 'post_render', 'verify_worker_output', 'close_browser', 'complete'];
const RENDERER_STEPS = ['cdp_gpu', 'cdp_command_line', 'page_open', 'webgl', 'page_close', 'complete'];
const RENDERERS = ['nvidia_d3d12', 'other_d3d12', 'other_nvidia', 'swiftshader', 'llvmpipe', 'software', 'other', 'unavailable'];
const WEBGL_RENDERERS = [...RENDERERS, 'context_unavailable'];
const FEATURES = ['enabled', 'disabled', 'software', 'other', 'unavailable'];
const RENDERER_CHECK_FIELDS = {
  cdp: RENDERERS, webgl: WEBGL_RENDERERS, webgl2: WEBGL_RENDERERS, webgl_feature: FEATURES, webgl2_feature: FEATURES,
  flags: ['expected', 'unexpected', 'unavailable'], readback: ['passed', 'mismatch', 'unavailable'],
};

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
  return Object.freeze({ stage: value.stage, outcome: value.outcome, ...(before ? { before } : {}), ...(after ? { after } : {}) });
}

function operatorRemotionProbeMode(value) {
  if (value === 'd3d12') return 'd3d12';
  return value === '1';
}

module.exports = { OPERATOR_REMOTION_GPU_PROBE_ENV, operatorRemotionProbeMode, D3D12_QUEUE_EVIDENCE,
  D3D12_CAPACITY_TIMING, D3D12_CAPACITY_REASONS, projectD3D12RendererCheck };

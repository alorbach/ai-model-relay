'use strict';

const OPERATOR_REMOTION_GPU_PROBE_ENV = 'AI_MODEL_RELAY_OPERATOR_REMOTION_GPU_PROBE_ONCE';
const D3D12_QUEUE_EVIDENCE = Object.freeze({ execution_scope: 'relay_queue_shared_gpu', host_exclusivity: 'unverified' });

function operatorRemotionProbeMode(value) {
  if (value === 'd3d12') return 'd3d12';
  return value === '1';
}

module.exports = { OPERATOR_REMOTION_GPU_PROBE_ENV, operatorRemotionProbeMode, D3D12_QUEUE_EVIDENCE };

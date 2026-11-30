'use strict';

const APISR_MODEL = 'model-relay:local-upscale:apisr-anime-x2';
const RESTRICTIONS_VERSION = 'apisr-academic-experimental-gpl3-v1';

function createRestrictedUseAcknowledgement(model, explicitlyAccepted) {
  if (model !== APISR_MODEL || explicitlyAccepted !== true) return null;
  return { model_id: model, restrictions_version: RESTRICTIONS_VERSION,
    accepted: true, accepted_at: new Date().toISOString() };
}

function hasRestrictedUseAcknowledgement(model, record) {
  if (model !== APISR_MODEL) return true;
  const acceptedAt = typeof record?.accepted_at === 'string' ? Date.parse(record.accepted_at) : NaN;
  return record?.model_id === model && record.restrictions_version === RESTRICTIONS_VERSION &&
    record.accepted === true && Number.isFinite(acceptedAt) && acceptedAt <= Date.now() &&
    new Date(acceptedAt).toISOString() === record.accepted_at;
}

function savedRestrictedUseAcknowledgement(model) {
  return require('./local-upscale').settings().model_records?.[model]?.restricted_use_acknowledgement;
}

// Migration is explicit per profile. Unmigrated models retain their legacy
// route; a migrated model can never fall back because evidence/consent fails.
function imageModelAdmission(profile, acknowledgement) {
  if (!profile) return 'unavailable';
  if (!profile.image_verified) return 'legacy';
  return hasRestrictedUseAcknowledgement(profile.id, acknowledgement) ? 'sandbox' : 'acknowledgement_required';
}

module.exports = { APISR_MODEL, RESTRICTIONS_VERSION, createRestrictedUseAcknowledgement,
  hasRestrictedUseAcknowledgement, savedRestrictedUseAcknowledgement, imageModelAdmission };

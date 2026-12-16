'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Only settings required by the operator's GPU startup configuration belong here.
const ALLOWED_KEYS = [
  'AI_MODEL_RELAY_GL_VIDEO_IMAGE',
  'AI_MODEL_RELAY_GL_VIDEO_RENDERER',
  'AI_MODEL_RELAY_GL_VIDEO_PROJECT_SHADERS',
  'AI_MODEL_RELAY_GL_VIDEO_DOCKER',
  'AI_MODEL_RELAY_GL_VIDEO_BACKEND',
  'AI_MODEL_RELAY_GL_VIDEO_ARTIFACT_ROOT',
  'AI_MODEL_RELAY_GL_VIDEO_FFMPEG',
  'AI_MODEL_RELAY_GL_VIDEO_SANDBOX_ENABLED',
  'AI_MODEL_RELAY_GL_VIDEO_ARTIFACT_PRIVATE_ROOT_CONFIRMED',
  'AI_MODEL_RELAY_BLENDER_OPTIX_IMAGE',
  'AI_MODEL_RELAY_BLENDER_OPTIX_VERIFIED',
  'AI_MODEL_RELAY_BLENDER_SANDBOX_ENABLED',
  'AI_MODEL_RELAY_BLENDER_ALLOW_PYTHON',
  'AI_MODEL_RELAY_BLENDER_DOCKER',
  'AI_MODEL_RELAY_BLENDER_IMAGE',
  'ALORBACH_RELAY_RENDER_UPLOADS_ENABLED',
  'ALORBACH_RELAY_RENDER_UPLOADS_ROOT',
  'ALORBACH_RELAY_RENDER_UPLOADS_PRIVATE_ROOT_CONFIRMED',
  'AI_MODEL_RELAY_BLENDER_ARTIFACT_ROOT',
  'AI_MODEL_RELAY_BLENDER_ARTIFACT_PRIVATE_ROOT_CONFIRMED',
];
const PROFILE_FILE = 'login-gpu-profile.json';
const MAX_BYTES = 64 * 1024;

function selectSettings(env) {
  const selected = {};
  for (const key of ALLOWED_KEYS) {
    if (Object.hasOwn(env, key) && typeof env[key] === 'string') {
      if (env[key].includes('\0')) throw new RangeError('GPU login profile value contains NUL');
      selected[key] = env[key];
    }
  }
  return selected;
}

function saveLoginGpuProfile(directory, env) {
  const content = JSON.stringify(selectSettings(env));
  if (Buffer.byteLength(content) > MAX_BYTES) throw new RangeError('GPU login profile is too large');
  fs.mkdirSync(directory, { recursive: true });
  const target = path.join(directory, PROFILE_FILE);
  const temporary = path.join(directory, `.${PROFILE_FILE}.${crypto.randomBytes(16).toString('hex')}.tmp`);
  let created = false;
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    created = true;
    fs.writeFileSync(fd, content, 'utf8');
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, target);
    created = false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* Preserve the original error. */ }
    }
    if (created) {
      try { fs.unlinkSync(temporary); } catch { /* Preserve the original error. */ }
    }
  }
}

function readLoginGpuProfile(directory) {
  let fd;
  try {
    fd = fs.openSync(path.join(directory, PROFILE_FILE), 'r');
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > MAX_BYTES) return {};
    const value = JSON.parse(buffer.toString('utf8', 0, length));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return selectSettings(value);
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError || error instanceof RangeError) return {};
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

module.exports = { saveLoginGpuProfile, readLoginGpuProfile, selectSettings };

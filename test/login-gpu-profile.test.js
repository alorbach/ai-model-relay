'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { saveLoginGpuProfile, readLoginGpuProfile } = require('../src/login-gpu-profile');

test('GPU login profile saves only allowed values and clears on an empty save', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-gpu-profile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(readLoginGpuProfile(dir), {});
  const env = {
    AI_MODEL_RELAY_GL_VIDEO_BACKEND: 'wgl',
    AI_MODEL_RELAY_BLENDER_DOCKER: 'C:\\Docker\\docker.exe',
    AI_MODEL_RELAY_BLENDER_IMAGE: 'sha256:abc',
    SECRET_TOKEN: 'must not persist',
    AI_MODEL_RELAY_GL_VIDEO_UNKNOWN: 'must not persist',
  };
  saveLoginGpuProfile(dir, env);
  assert.deepEqual(readLoginGpuProfile(dir), {
    AI_MODEL_RELAY_GL_VIDEO_BACKEND: 'wgl',
    AI_MODEL_RELAY_BLENDER_DOCKER: 'C:\\Docker\\docker.exe',
    AI_MODEL_RELAY_BLENDER_IMAGE: 'sha256:abc',
  });
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'login-gpu-profile.json'), 'utf8'), /must not persist|SECRET_TOKEN/);
  assert.throws(() => saveLoginGpuProfile(dir, { AI_MODEL_RELAY_GL_VIDEO_BACKEND: 'x'.repeat(65537) }), RangeError);
  assert.throws(() => saveLoginGpuProfile(dir, { AI_MODEL_RELAY_GL_VIDEO_BACKEND: 'wgl\0bad' }), RangeError);
  assert.equal(readLoginGpuProfile(dir).AI_MODEL_RELAY_GL_VIDEO_BACKEND, 'wgl');
  const rename = fs.renameSync;
  try {
    fs.renameSync = () => { throw new Error('simulated rename failure'); };
    assert.throws(() => saveLoginGpuProfile(dir, { AI_MODEL_RELAY_GL_VIDEO_BACKEND: 'other' }), /simulated rename failure/);
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(readLoginGpuProfile(dir).AI_MODEL_RELAY_GL_VIDEO_BACKEND, 'wgl');
  assert.deepEqual(fs.readdirSync(dir), ['login-gpu-profile.json']);
  saveLoginGpuProfile(dir, {});
  assert.deepEqual(readLoginGpuProfile(dir), {});
});

test('corrupted, oversized, and untrusted profiles cannot inject settings', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-gpu-profile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'login-gpu-profile.json');
  for (const content of ['{broken', 'null', '[]', 'x'.repeat(65537)]) {
    fs.writeFileSync(file, content);
    assert.deepEqual(readLoginGpuProfile(dir), {});
  }
  fs.writeFileSync(file, JSON.stringify({ SECRET_TOKEN: 'secret', AI_MODEL_RELAY_GL_VIDEO_BACKEND: 'wgl', AI_MODEL_RELAY_BLENDER_IMAGE: 1 }));
  assert.deepEqual(readLoginGpuProfile(dir), { AI_MODEL_RELAY_GL_VIDEO_BACKEND: 'wgl' });
  fs.writeFileSync(file, JSON.stringify({ AI_MODEL_RELAY_GL_VIDEO_BACKEND: 'wgl\0bad' }));
  assert.deepEqual(readLoginGpuProfile(dir), {});
});

'use strict';

const choices = {
  plan_version: [1, 2],
  audio_copy: [true, false],
  video_codec: ['h264', 'hevc'],
  color_primaries: ['bt709', 'bt2020'],
  color_trc: ['bt709', 'iec61966-2-1'],
  colorspace: ['bt709', 'bt2020nc'],
  color_range: ['tv', 'pc'],
};
const WGL_OPTION_KEYS = [...Object.keys(choices), 'audio_bitrate'];
const WGL_CAPABILITIES = Object.freeze({
  gl_video_plan_version: 2, audio_channels_max: 2, audio_bitrate_max: '512k',
  audio_copy: true, textures_max: 8, texture_size_max: 8192,
  texture_array_layers_max: 0, frame_data_floats: 16, color_tags: true,
  video_codecs: Object.freeze(choices.video_codec),
});

function normalizeWglOptions(payload, settings, native) {
  for (const key of WGL_OPTION_KEYS) {
    if (!Object.hasOwn(payload, key)) continue;
    if (!native) return false;
    const value = payload[key];
    if (key === 'audio_bitrate') {
      if (typeof value !== 'string' || !/^[1-9]\d{1,2}k$/.test(value)) return false;
      const kbps = Number(value.slice(0, -1));
      if (kbps < 64 || kbps > 512) return false;
    } else if (!choices[key].includes(value)) return false;
    settings[key] = value;
  }
  if (settings.audio_copy) {
    const file = settings.params?.audio_file;
    return settings.plan_version === 2 && settings.audio_bitrate === undefined &&
      typeof file === 'string' && Buffer.byteLength(file) <= 512 &&
      !/[\\:\p{C}]/u.test(file) && !file.split('/').some(part => !part || part === '.' || part === '..') &&
      /\.(m4a|mp4|aac|ogg|opus)$/i.test(file);
  }
  return true;
}

module.exports = { WGL_OPTION_KEYS, WGL_CAPABILITIES, normalizeWglOptions };

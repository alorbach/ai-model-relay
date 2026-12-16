# Audio-reactive OpenGL video job

On a Relay configured for [Windows WGL](../../docs/render-gl-video.md#windows-native-worker) the example writes a binary render plan in the CPU-only Python sandbox. Keep the requested duration and params.duration_sec equal, up to 600 seconds. For a custom shader, include `aurora.frag` beside `render_job.py` and `demo.wav` in the ZIP and set `payload.fragment_shader` to `aurora.frag`. Check `gl_video_sandbox.project_shaders` first. The [fragment shader contract](../../docs/render-gl-video.md#upload-a-fragment-shader) describes the uniforms and limits. Omitting the field uses the built-in Windows shader.

This example renders a GLSL colour field and text overlay driven by the bass energy of the included, generated audio loop. It writes one H.264 MP4 with AAC audio: 3840 × 2160, 60 fps, 10 seconds by default. `duration_sec` can be set to 300 for a five-minute render; the ten-second audio loop repeats. Other dimensions and frame rates are intentionally fixed. The output duration is rounded to the nearest whole frame.

The environment needs Python 3.11, the packages in `requirements.txt`, an NVIDIA GPU exposed to EGL with an OpenGL 3.3 core context, and FFmpeg built with `h264_nvenc` and AAC support. Software OpenGL is rejected. FFmpeg uses NVENC `p5`, `hq`, VBR CQ 19, 45M/68M/90M rate controls, High profile, yuv420p, GOP 120 and 3 B-frames; audio is AAC 320k at 48 kHz. The worker must have write access to the output directory and permission to use the GPU. Its source directory can be read-only.

Install the requirements in the worker environment ahead of time. Package the **contents** of this directory (not its enclosing folder) in the job's source ZIP; `render_job.py` and `demo.wav` must be at the ZIP root. `demo.wav` is included, but can be regenerated with `python generate_audio.py` before packaging. The generator uses only the standard library.

Example worker invocation, with `/job/src` as the working directory:

```sh
python render_job.py --out /output/video.mp4 --params /job/params.json
```

`/job/params.json` contains e.g. `{"duration_sec": 300}`. An empty object selects 10 seconds; valid durations are 1–3600 seconds. The source copy of `params.json` provides a local example. The output path is overwritten if it already exists.

Progress is printed to stdout as `PROGRESS n/total`, once initially and then roughly once per second of video. The final `BENCHMARK` line reports wall-clock throughput (`effective_fps`), render plus GPU readback time and throughput, time blocked writing frames to FFmpeg, and finalization time. FFmpeg encodes concurrently with rendering; therefore effective throughput includes the whole encoding pipeline and is not an isolated NVENC measurement. Renderer information and FFmpeg diagnostics go to stderr. A nonzero process exit means the result should not be treated as a completed video.

## WGL v2 texture and stereo example

To copy a compatible 48 kHz stereo AAC-LC or Opus track, add the source to the ZIP and use `"audio_copy":true` alongside `"plan_version":2`. Set `params.audio_file` to its relative filename. The track must already match the video length. The first top patch reads `u_data[0..2]` and turns white at frame 120 and black at frame 180.

Package **only** `render_job_v2.py` and `texture_v2.frag` at the ZIP root. A generated ten-second stereo test signal (440 Hz left, 880 Hz right) needs no audio file. For your own stereo WAV or FLAC at 44.1 or 48 kHz, add it to the ZIP and set `params.audio_file` to its relative path. The file is repeated or trimmed to the requested duration; bass is computed from its mono mix. The example uses `soundfile` and NumPy from the sandbox image.

Set `entrypoint` to `render_job_v2.py`, `fragment_shader` to `texture_v2.frag`, `plan_version` to `2`, `width` to `3840`, `height` to `2160`, `fps` to `60`, `duration_sec` to `10`, `output_format` to `mp4`, and `params` to `{"duration_sec":10}`. The operator must enable project shaders. This WGL-only example generates eight 4096 × 4096 procedural RGBA textures and selects a different texture each second, cycling after eight seconds. See the [v2 wire format and API](../../docs/render-gl-video.md#wgl-plan-version-2). The shader draws a four-color uniform test strip along the top; expected values and lossy-encoding caveats are documented there.

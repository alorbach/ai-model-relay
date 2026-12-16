# GL video jobs

The operator selects one backend per Relay instance. `egl` runs the project and its custom GLSL inside Docker. `wgl` runs Python in a CPU-only Docker container and renders either the default shader or an uploaded fragment shader on Windows. Build 58 predates this route.

## Windows native worker

Build the Docker image as described below. Publish the .NET 10 Windows worker from the repository root and keep the EXE, DLL and runtime JSON files together in a trusted directory. Use an interactive Windows session with the NVIDIA OpenGL driver, .NET 10 runtime and FFmpeg with h264_nvenc.

```powershell
dotnet publish native/gl-video/GlVideo.csproj -c Release -o .build/gl-native
& .\.build\gl-native\GlVideo.exe --probe
$env:AI_MODEL_RELAY_GL_VIDEO_BACKEND = 'wgl'
$env:AI_MODEL_RELAY_GL_VIDEO_RENDERER = (Resolve-Path .build/gl-native/GlVideo.exe).Path
$env:AI_MODEL_RELAY_GL_VIDEO_FFMPEG = (Get-Command ffmpeg.exe).Source
```

In WGL mode use the same HTTP example below. Check `gl_video_sandbox.backend` for `wgl` and `input_protocol` for `wgl-plan`. Only MP4 is supported, up to 600 seconds with at least one frame. Windows uses a hidden OpenGL 3.3+ core context. Project paths, Python code, environment variables and encoder options never enter the native command line.

### Upload a fragment shader

Check `gl_video_sandbox.project_shaders == true`. Put [aurora.frag](../examples/gl-video/aurora.frag), render_job.py and demo.wav at the root of the example ZIP, and add `"fragment_shader":"aurora.frag"` to the payload with a new request ID. The field also accepts nested relative paths such as `shaders/lake.glsl`. Omit it to use the embedded ambient-v1 shader. The job reports `shader: "project"` when a project shader is selected. A missing, invalid or disabled shader fails the request or job without a fallback.

Supply a single ASCII .frag or .glsl file of 1–65536 bytes starting with `#version 330 core`. Use a regular main function and one vec4 color output. The vertex stage and fullscreen geometry are fixed. The following inputs are optional.

```glsl
#version 330 core
in vec2 uv;                 // normalized coordinates, origin at top left in the MP4
uniform float u_time;       // seconds from frame zero
uniform float u_bass;       // 0..1, supplied by the Python plan
uniform vec2 u_resolution;  // pixels
uniform int u_frame;        // zero-based
uniform sampler2D u_text;   // RGBA overlay from the plan
out vec4 fragColor;
void main() {
    vec3 rgb = 0.5 + 0.5 * cos(u_time + uv.xyx * 4.0 + vec3(0, 2, 4));
    vec4 title = texture(u_text, uv);
    fragColor = vec4(mix(rgb * (0.7 + 0.3 * u_bass), title.rgb, title.a), 1.0);
}
```

Use self-contained source. Includes, extensions, pragmas, backslash continuations, external assets and additional stages are unavailable. The project still needs a Python entrypoint that writes the normal plan. Docker snapshots the selected source from the extracted project before starting Python. The trusted bootstrap appends a little-endian uint32 length and shader bytes after the PCM. Python cannot choose or append this trailer.

For operator setup, publish into a dedicated trusted directory containing only the renderer binaries. Allow read and execute for Windows application packages on **that directory only**. Never grant write access to jobs. For example, after the publish step above on Windows:

```powershell
icacls.exe (Resolve-Path .build/gl-native).Path /grant '*S-1-15-2-1:(OI)(CI)(RX)'
$env:AI_MODEL_RELAY_GL_VIDEO_PROJECT_SHADERS = '1'
```

Test privately before enabling external access. Each project shader is checked and compiled inside a disposable Windows AppContainer without added capabilities. A Windows Job Object allows one process, limits memory to 1 GiB and terminates the child when its launcher exits. The launcher passes only three one-way pipe handles and a restricted environment. An additional 60-second inactivity timer covers shader startup and frame progress. These limits cannot prevent all graphics driver faults, GPU contention or Windows driver resets. Keep pairing restricted to trusted clients. Compiler diagnostics appear in log_tail.

The sandbox sets `RELAY_GL_VIDEO_MODE=wgl-plan` and invokes the script with `--out /output/plan.bin`. It also supplies `RELAY_GL_VIDEO_WIDTH`, `HEIGHT`, `FPS`, `DURATION_SEC` and `OUTPUT_FORMAT` under that same prefix. Write these fields consecutively without headers or padding.

1. One little-endian float32 bass value in [0,1] per frame.
2. One width × height RGBA8 overlay, top row first.
3. Mono 48 kHz signed 16-bit little-endian PCM for the requested duration.

Frame and sample counts use floor(duration × rate + 0.5). The Relay verifies container removal and validates this fixed layout before starting native execution. The renderer sends RGB24 frames to FFmpeg. NVENC encodes H.264 and FFmpeg duplicates mono to stereo for AAC. Allow room for the temporary MP4 and PCM under the operator's local Temp directory in addition to the artifact reservation. During Python preparation GPU progress stays at zero. WGL timings cover the frame loop and include pipe waits in `total_ms`. Asynchronous GPU work overlaps encoding, so `render_ms` is CPU time spent submitting and collecting frames measured by a wall clock, not a standalone GPU throughput measurement.

## Contract

Use the paired Origin and X-Alorbach-Bridge-Token on every request, including downloads. Add Cloudflare Access service headers when required. GET `/v1/relay/render/capabilities` reports `gl_video_sandbox` configuration, storage limits and quarantine. Its operational flag describes admission readiness. Each job checks its actual OpenGL renderer.

POST `/v1/relay/jobs/render/gl-video` with application/json and a Content-Length, up to 64 KiB. A request ID uses 1–80 letters, digits, underscores or hyphens. Reuse it with an identical payload to poll the same job after a lost response. A different payload with the same ID returns 409. IDs and status are process-local.

| Payload field | Contract |
|---|---|
| upload_id | Completed owned ZIP, up to 256 MiB, 4096 entries, 1 GiB expanded. Stored or deflated regular files and directories only. |
| entrypoint | Relative Python path such as render_job.py. No absolute paths, traversal, backslashes or links. |
| fragment_shader | Optional WGL project path. Requires operator opt-in. The default is the embedded shader. |
| params | Free JSON object, defaults to {}. Written as /job/params.json. |
| width, height | Required even integers from 2 through 3840 and 2160 respectively. |
| fps, duration_sec | Integer 1–60 fps and positive duration up to 7200 seconds. The project must produce matching video. |
| output_format | mp4 by default. For segments_zip write zero-padded segment0001.mp4, segment0002.mp4 etc. directly under /output. |
| timeout_sec | Integer 1–7200, default 3600. |

In EGL mode the worker runs Python from read-only /job/src with the selected script and arguments `--out /output/video.mp4 --params /job/params.json`. Use H.264 or HEVC with a readable MP4 video track. The worker checks video metadata with ffprobe under a separate UID. It cannot certify the encoder chosen by arbitrary uploaded code. The example uses h264_nvenc. Projects may explicitly use hevc_nvenc or libx264. EGL must always be GPU-backed.

POST returns HTTP 202. An abbreviated response looks like

```json
{"success":true,"job":{"id":"ad880c6b-56eb-443e-8ec2-4e98fd6493d9","status":"queued","status_url":"/v1/relay/jobs/render/gl-video/ad880c6b-56eb-443e-8ec2-4e98fd6493d9","progress":0,"fps":null,"gpu_renderer":null,"artifacts":[]}}
```

Poll job.status_url until completed, failed, cancelled or quarantined. DELETE that URL or POST job.cancel_url to cancel. Quarantine reserves the shared GPU slot until the worker is reconciled. Progress lines `PROGRESS 60/600` update job.progress between 0 and 1 and job.fps (average). Status includes elapsed_seconds and gpu_renderer when available. Failed jobs include log_tail, bounded to the last 200 lines and 16 KiB. Treat all project logs as untrusted. Successful outputs include artifacts[0].url, mime_type, size_bytes and sha256. Worker timing is in benchmark and optional project measurements in project_benchmark.

## Example with Bash, curl, jq and zip

Set BASE to the configured Relay origin, ORIGIN to your paired origin and TOKEN to the corresponding secret via your secret manager. On Cloudflare supply CF_ID and CF_SECRET as well. Run from repository root.

```bash
set -euo pipefail
auth=(-H "Origin: $ORIGIN" -H "X-Alorbach-Bridge-Token: $TOKEN")
if [[ -n ${CF_ID:-} ]]; then
  auth+=(-H "CF-Access-Client-Id: $CF_ID" -H "CF-Access-Client-Secret: $CF_SECRET")
fi
api() { curl -fsS "${auth[@]}" "$@"; }
api "$BASE/v1/relay/render/capabilities" | jq -e '.gl_video_sandbox.operational == true'
tmp=$(mktemp -d)
(cd examples/gl-video && zip -q "$tmp/project.zip" render_job.py demo.wav)
meta=$(jq -nc --argjson n "$(wc -c < "$tmp/project.zip")" --arg sha "$(sha256sum "$tmp/project.zip" | cut -d' ' -f1)" '{total_bytes:$n,sha256:$sha}')
upload=$(api -F "metadata=$meta;type=application/json" -F "file=@$tmp/project.zip;type=application/octet-stream" "$BASE/v1/relay/render/uploads/multipart" | jq -er .upload.id)
seconds=10  # use 300 for the five-minute run
jq -n --arg id "$(uuidgen)" --arg upload "$upload" --argjson s "$seconds" \
  '{request_id:$id,payload:{upload_id:$upload,entrypoint:"render_job.py",params:{duration_sec:$s},width:3840,height:2160,fps:60,duration_sec:$s,output_format:"mp4",timeout_sec:3600}}' > "$tmp/request.json"
status=$(api -H 'Content-Type: application/json' --data-binary "@$tmp/request.json" "$BASE/v1/relay/jobs/render/gl-video" | jq -er .job.status_url)
# Optional cancellation before completion: api -X DELETE "$BASE$status"
while true; do
  job=$(api "$BASE$status" | jq -ec .job)
  case $(jq -r .status <<<"$job") in
    completed) break ;;
    cancelled|failed|quarantined) echo "$job" >&2; exit 1 ;;
  esac
  sleep 2
done
url=$(jq -er '.artifacts[0].url' <<<"$job")
sha=$(jq -er '.artifacts[0].sha256' <<<"$job")
api --range 0-1048575 "$BASE$url" -o "$tmp/movie.mp4"
api -C - "$BASE$url" -o "$tmp/movie.mp4"
echo "$sha  $tmp/movie.mp4" | sha256sum -c -
```

Single byte ranges return 206 with Accept-Ranges, Content-Range and a strong SHA-256 ETag. Unsatisfiable or multiple ranges return 416. A mismatched If-Range requests the full file. For large inputs behind a proxy use the [chunked upload API](render-upload-store.md).

## Operator setup

Build with `docker build -t relay-gl-video:local sandbox/gl-video`. Use an immutable image ID from docker image inspect. Test on a private instance with an isolated storage root before enabling external access. Set these server environment variables under the AI_MODEL_RELAY_GL_VIDEO_ prefix.

| Suffix | Value |
|---|---|
| SANDBOX_ENABLED | 1 after verification |
| BACKEND | wgl on Windows for the built-in shader, egl by default |
| PROJECT_SHADERS | 1 to accept a ZIP fragment shader on WGL, disabled by default |
| RENDERER | WGL only. Absolute path to the published GlVideo.exe |
| FFMPEG | WGL only. Absolute path to the Windows NVENC-enabled ffmpeg.exe |
| DOCKER | Absolute path to Docker CLI |
| IMAGE | sha256 image ID |
| ARTIFACT_ROOT | Dedicated private directory outside the other job stores |
| ARTIFACT_PRIVATE_ROOT_CONFIRMED | 1 after restricting access to the Relay account |

The existing upload service must also be enabled. Defaults allow 128 uploads per bot and 128 retained GL jobs per owner, 512 GL jobs globally, four unfinished per owner and 32 globally. GL jobs expire after 24 hours. Reserve 20 GiB plus control data per running job in the shared storage budget. Published results use their actual size. The container runs with no network or host mounts, a read-only root, 4 CPUs, nice 10, 32 GiB memory, and separate 20 GiB tmpfs limits on /tmp and /output. Memory is shared by tmpfs and processes. GPU memory is shared with the host. Only allow trusted paired projects.

## WIN11AL acceptance on 2026-12-16

The uploaded Aurora example rendered in an AppContainer on `NVIDIA GeForce RTX 3060/PCIe/SSE2`. The 600-frame WGL loop took 17.299 s (34.68 fps including pipe waits). The complete job took 24.373 s, or 24.809 s through verified HTTP range download. FFprobe confirmed H.264, 3840×2160 at 60 fps, 10 seconds, stereo AAC 48 kHz. The 44,762,770-byte MP4 matched SHA-256 `fc7f877773de9540c4c9ed92df008e30b66bed37c09c0ae8f174caba17b34447`. A separate invalid shader returned a compiler error. Cancellation at 10% confirmed termination without publishing a partial file.

Native WGL passed on the local test Relay. The sample project used the CPU-only preparation image `sha256:debb4986dbdb7215c8468cda0e31e7c3c923779d2eb3353e360b6f7d85ac69f8`. The renderer reported `NVIDIA GeForce RTX 3060/PCIe/SSE2`. The 600-frame loop took 18.490 s (32.45 frames/s including output waits). The job took 22.072 s and submission through verified download took 22.590 s. FFprobe reported 10.000 s, H.264, 3840×2160 at 60 fps and stereo AAC at 48 kHz. The 12,485,112-byte range download matched SHA-256 `77472856e8ee1db357f20e2daaff7ffbc4a508adc0ba8dfc0e68a58ba5c6a352`. The measurements below cover separate EGL and transport tests.

The repeat after adding the native disk capacity check produced an identical MP4 in 30.242 s (25.814 s frame loop, 23.24 fps). Both runs used h264_nvenc p5. The 320 kbit/s AAC target yielded about 230 kbit/s for this duplicated mono loop. A separate cancellation at 10% confirmed worker termination and published no file.

- Docker Desktop WSL2, RTX 3060, driver 617.14. With graphics,video,compute,utility and all GPUs, ModernGL EGL returned Mesa OpenGL 4.5 core and `llvmpipe (LLVM 15.0.6, 256 bits)`. The job rejected this renderer before starting Python project code. A separate Mesa 25 D3D12 diagnostic failed EGL initialization with 0x3001. D3D12CreateDevice returned 0x887a0004 inside Docker and WSL. EGL throughput remains unmeasured.
- Standalone FFmpeg h264_nvenc test, constant-color 4K60 input, requested p5 settings, 600 frames, no audio, null muxer. 10.968 s wall time or 54.7 fps including input generation. See [example settings](../examples/gl-video/README.md).
- Real HTTP route with a simulated worker supplying a pre-encoded NVENC test pattern repeated to 300 seconds, H.264 + AAC, 3840×2160, 60 fps, 18000 frames. All 307 ranges of up to 8 MiB returned 206. All 2571552439 bytes matched SHA-256 `e83bd6e02b66bff59ecf1535eededc99721a2bd991ff1e5ef7097aef2aa30e21`. This isolated test covers storage and HTTP range handling. Public tunnel delivery remains untested.
- Local test server with real multipart upload and Docker worker confirmed software rejection, error log, cancellation, one-second timeout with a padded upload, and container removal.

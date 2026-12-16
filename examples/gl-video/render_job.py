"""Render a deterministic 4K60 audio-reactive OpenGL video through NVENC."""
import argparse
import json
import math
import os
import subprocess
import sys
import time
import wave
from pathlib import Path

import librosa
import numpy as np
from PIL import Image, ImageDraw, ImageFont

WIDTH, HEIGHT, FPS = 3840, 2160, 60
AUDIO_SAMPLE_RATE = 48000
HERE = Path(__file__).resolve().parent

VERTEX = '''#version 330 core
in vec2 in_pos;
out vec2 uv;
void main() { uv = in_pos * 0.5 + 0.5; gl_Position = vec4(in_pos, 0.0, 1.0); }
'''
FRAGMENT = '''#version 330 core
in vec2 uv;
out vec4 fragColor;
uniform float u_time;
uniform float u_bass;
uniform sampler2D u_text;
void main() {
    vec2 p = (uv - 0.5) * vec2(1.7777778, 1.0);
    float t = u_time * 0.20;
    float pulse = 0.75 + 0.45 * u_bass;
    vec2 a = p - vec2(0.30 * sin(t), 0.20 * cos(t * 0.8));
    vec2 b = p - vec2(-0.45 * cos(t * 0.7), 0.20 * sin(t));
    vec2 c = p - vec2(0.35 * cos(t * 0.5 + 2.0), -0.32);
    float ga = exp(-dot(a,a) * (2.8 / pulse));
    float gb = exp(-dot(b,b) * (3.4 / pulse));
    float gc = exp(-dot(c,c) * 4.0);
    vec3 col = vec3(0.012, 0.014, 0.040)
        + ga * vec3(0.12, 0.16, 0.40)
        + gb * vec3(0.24, 0.045, 0.22)
        + gc * vec3(0.025, 0.19, 0.22);
    col *= 0.88 + 0.12 * cos(length(p) * 6.0 - t * 1.8);
    col = pow(max(col, 0.0), vec3(0.88));
    vec4 label = texture(u_text, uv);
    col = mix(col, label.rgb, label.a);
    fragColor = vec4(col, 1.0);
}
'''


def load_params(path):
    with open(path, encoding='utf-8') as stream:
        params = json.load(stream)
    if not isinstance(params, dict):
        raise ValueError('params must be a JSON object')
    duration = params.get('duration_sec', 10)
    if isinstance(duration, bool) or not isinstance(duration, (int, float)) or not math.isfinite(duration) or not 1 <= duration <= 3600:
        raise ValueError('duration_sec must be a finite number between 1 and 3600')
    return duration


def bass_envelope(audio_path):
    samples, sr = librosa.load(str(audio_path), sr=AUDIO_SAMPLE_RATE, mono=True)
    if len(samples) == 0:
        raise ValueError('audio file is empty')
    hop = 512
    spectrum = np.abs(librosa.stft(samples, n_fft=2048, hop_length=hop))
    freqs = librosa.fft_frequencies(sr=sr, n_fft=2048)
    bass = np.sqrt(np.mean(spectrum[(freqs >= 30) & (freqs <= 180)] ** 2, axis=0))
    scale = float(np.percentile(bass, 95))
    bass = np.clip(bass / max(scale, 1e-8), 0, 1)
    return bass, hop / sr, len(samples) / sr


def text_texture_bytes():
    # Pillow's built-in font is embedded, so no host font is needed.
    image = Image.new('RGBA', (WIDTH, HEIGHT), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    title = ImageFont.load_default(size=176)
    subtitle = ImageFont.load_default(size=38)
    draw.text((WIDTH / 2, HEIGHT / 2 - 35), 'COLOUR IN MOTION', font=title,
              fill=(246, 246, 255, 236), anchor='mm', stroke_width=0)
    draw.text((WIDTH / 2, HEIGHT / 2 + 125), 'A STUDY IN SOUND AND LIGHT', font=subtitle,
              fill=(223, 230, 250, 190), anchor='mm')
    return image.tobytes()


def write_wgl_plan(path, duration, audio):
    if (os.environ.get('RELAY_GL_VIDEO_WIDTH') != str(WIDTH)
            or os.environ.get('RELAY_GL_VIDEO_HEIGHT') != str(HEIGHT)
            or os.environ.get('RELAY_GL_VIDEO_FPS') != str(FPS)
            or os.environ.get('RELAY_GL_VIDEO_OUTPUT_FORMAT') != 'mp4'):
        raise ValueError('the WGL example requires 3840x2160 at 60 fps with mp4 output')
    if duration > 600 or float(os.environ['RELAY_GL_VIDEO_DURATION_SEC']) != duration:
        raise ValueError('the WGL example requires matching params and job durations up to 600 seconds')

    frames = math.floor(duration * FPS + 0.5)
    samples = math.floor(duration * AUDIO_SAMPLE_RATE + 0.5)
    bass, hop_seconds, loop_seconds = bass_envelope(audio)
    times = np.arange(frames) / FPS
    envelope = np.interp((times % loop_seconds) / hop_seconds, np.arange(len(bass)), bass)
    with wave.open(str(audio), 'rb') as wav:
        if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) != (1, 2, AUDIO_SAMPLE_RATE):
            raise ValueError('the WGL example requires a 48 kHz mono 16-bit PCM WAV')
        loop_samples = wav.getnframes()
        pcm = wav.readframes(loop_samples)
        if not loop_samples or len(pcm) != loop_samples * 2:
            raise ValueError('the WGL example requires a complete WAV audio loop')

    loops, tail = divmod(samples, loop_samples)
    with Path(path).open('xb') as output:
        output.write(envelope.astype('<f4').tobytes())
        output.write(text_texture_bytes())
        for _ in range(loops):
            output.write(pcm)
        output.write(pcm[:2 * tail])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--params', required=True)
    args = parser.parse_args()
    duration = load_params(args.params)
    audio = HERE / 'demo.wav'
    if os.environ.get('RELAY_GL_VIDEO_MODE') == 'wgl-plan':
        write_wgl_plan(args.out, duration, audio)
        return

    import moderngl

    frames = round(duration * FPS)
    # Match the video and audio exactly to the rounded whole-frame duration.
    duration = frames / FPS
    bass, hop_seconds, loop_seconds = bass_envelope(audio)
    bass_positions = np.arange(len(bass))
    ctx = moderngl.create_standalone_context(require=330, backend='egl')
    vendor = ctx.info.get('GL_VENDOR', '')
    renderer = ctx.info.get('GL_RENDERER', '')
    if 'nvidia' not in renderer.lower():
        raise RuntimeError(f'NVIDIA OpenGL required; got {vendor} / {renderer}')
    print(f'OpenGL: {vendor} / {renderer} / {ctx.info.get("GL_VERSION", "")}', file=sys.stderr, flush=True)
    program = ctx.program(vertex_shader=VERTEX, fragment_shader=FRAGMENT)
    vertices = ctx.buffer(np.array([-1, -1, 1, -1, -1, 1, 1, 1], dtype='f4').tobytes())
    vao = ctx.simple_vertex_array(program, vertices, 'in_pos')
    target = ctx.simple_framebuffer((WIDTH, HEIGHT), components=3)
    target.use()
    texture = ctx.texture((WIDTH, HEIGHT), 4, text_texture_bytes())
    texture.filter = (moderngl.LINEAR, moderngl.LINEAR)
    texture.use(0)
    program['u_text'].value = 0
    command = [
        'ffmpeg', '-hide_banner', '-loglevel', 'warning', '-y',
        '-f', 'rawvideo', '-pixel_format', 'rgb24', '-video_size', f'{WIDTH}x{HEIGHT}',
        '-framerate', str(FPS), '-i', 'pipe:0', '-stream_loop', '-1', '-i', str(audio),
        '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'h264_nvenc', '-preset', 'p5',
        '-tune', 'hq', '-rc', 'vbr', '-cq', '19', '-b:v', '45M', '-maxrate', '68M',
        '-bufsize', '90M', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-g', '120',
        '-bf', '3', '-c:a', 'aac', '-b:a', '320k', '-ar', '48000',
        '-t', f'{duration:.9f}', '-movflags', '+faststart', args.out,
    ]
    process = subprocess.Popen(command, stdin=subprocess.PIPE)
    start = time.perf_counter()
    render_seconds = pipe_seconds = 0.0
    try:
        print(f'PROGRESS 0/{frames}', flush=True)
        for i in range(frames):
            tick = time.perf_counter()
            t = i / FPS
            sample = (t % loop_seconds) / hop_seconds
            program['u_time'].value = t
            program['u_bass'].value = float(np.interp(sample, bass_positions, bass))
            vao.render(mode=moderngl.TRIANGLE_STRIP)
            pixels = target.read(components=3, alignment=1)
            render_seconds += time.perf_counter() - tick
            tick = time.perf_counter()
            process.stdin.write(pixels)
            pipe_seconds += time.perf_counter() - tick
            if (i + 1) % FPS == 0 or i + 1 == frames:
                print(f'PROGRESS {i + 1}/{frames}', flush=True)
        process.stdin.close()
        result = process.wait()
        if result:
            raise RuntimeError(f'ffmpeg exited with status {result}')
    except BaseException:
        if not process.stdin.closed:
            try:
                process.stdin.close()
            except BrokenPipeError:
                pass
        if process.poll() is None:
            process.terminate()
        process.wait()
        raise
    elapsed = time.perf_counter() - start
    print(f'BENCHMARK frames={frames} elapsed_sec={elapsed:.3f} effective_fps={frames / elapsed:.2f} '
          f'render_read_sec={render_seconds:.3f} render_read_fps={frames / render_seconds:.2f} '
          f'pipe_wait_sec={pipe_seconds:.3f} '
          f'ffmpeg_finalize_sec={max(0, elapsed - render_seconds - pipe_seconds):.3f}', flush=True)


if __name__ == '__main__':
    main()

"""Container-only fixed NVENC worker; stdout is exclusively fragmented MP4."""
import json
import os
import subprocess
import sys
import tempfile

MAX_INPUT = 256 * 1024 ** 2


def main():
    settings = json.loads(os.environ['RELAY_ENCODE_SETTINGS'])
    if set(settings) != {'upload_id', 'preset', 'duration_seconds', 'width', 'source_mime_type'}:
        raise ValueError('settings')
    width, duration = settings['width'], settings['duration_seconds']
    if type(width) is not int or width < 64 or width > 3840 or width % 2:
        raise ValueError('width')
    if type(duration) not in (int, float) or not 0 < duration <= 600:
        raise ValueError('duration')
    codecs = {'h264-nvenc': ('h264_nvenc', '23'), 'hevc-nvenc': ('hevc_nvenc', '25')}
    codec, quality = codecs[settings['preset']]
    mime = settings['source_mime_type']
    if mime not in ('video/mp4', 'video/quicktime', 'video/webm'):
        raise ValueError('mime')
    with tempfile.TemporaryDirectory(prefix='encode-', dir='/tmp') as directory:
        source = os.path.join(directory, 'source')
        size = 0
        with open(source, 'xb') as target:
            while True:
                chunk = sys.stdin.buffer.read(65536)
                if not chunk:
                    break
                size += len(chunk)
                if size > MAX_INPUT:
                    raise ValueError('input limit')
                target.write(chunk)
        if size == 0:
            raise ValueError('empty input')
        webm = mime == 'video/webm'
        args = ['/usr/bin/ffmpeg', '-hide_banner', '-nostdin', '-loglevel', 'error', '-max_alloc', '67108864',
                '-protocol_whitelist', 'file', '-format_whitelist', 'matroska,webm' if webm else 'mov',
                '-f', 'matroska' if webm else 'mov']
        if not webm:
            args += ['-enable_drefs', '0', '-use_absolute_path', '0']
        args += ['-threads', '2', '-max_pixels', '8294400', '-i', source,
                 '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-map_chapters', '-1', '-sn', '-dn',
                 '-t', str(duration), '-filter_threads', '2', '-filter_complex_threads', '2',
                 '-vf', f'scale={width}:2160:force_original_aspect_ratio=decrease:force_divisible_by=2',
                 '-c:v', codec, '-preset', 'p4', '-cq', quality, '-pix_fmt', 'yuv420p',
                 '-c:a', 'aac', '-b:a', '192k', '-threads', '2',
                 '-movflags', '+frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1']
        subprocess.run(args, check=True, stdin=subprocess.DEVNULL, env={'PATH': '/usr/bin:/bin', 'NVIDIA_DRIVER_CAPABILITIES': 'video,utility'})


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('encode failed', file=sys.stderr)
        sys.exit(1)

'use strict';

// Fixed program passed to Python inside the pinned experiment image only.
// A fresh CPU-only container decodes source and result independently of CUDA.
// Protocol: big-endian uint32 source length, source bytes, result through EOF.
module.exports = String.raw`
import hashlib, json, os, resource, struct, sys, tempfile
from fractions import Fraction
from pathlib import Path
import av

def require(value):
    if not value:
        raise ValueError('video_contract_rejected')

def copy_exact(stream, destination, count):
    while count:
        chunk = stream.read(min(count, 65536))
        require(chunk)
        destination.write(chunk)
        count -= len(chunk)

def scan(file, output=False):
    timeline, audio_hash, packets = [], hashlib.sha256(), 0
    with av.open(str(file), format='matroska') as media:
        streams = list(media.streams)
        videos = [s for s in streams if s.type == 'video']
        audios = [s for s in streams if s.type == 'audio']
        require(len(videos) == 1 and len(audios) <= 1 and len(streams) == 1 + len(audios))
        video, audio = videos[0], audios[0] if audios else None
        width, height = video.width, video.height
        require(0 < width <= (2048 if output else 512) and 0 < height <= (2048 if output else 512))
        require(width % 2 == 0 and height % 2 == 0)
        require(video.codec_context.name in (('h264',) if output else ('h264', 'ffv1')))
        if output:
            require(getattr(video.codec_context.format, 'name', None) == 'yuv420p')
        video.codec_context.thread_count = 2
        properties = None
        if audio:
            context = audio.codec_context
            properties = (context.name, context.sample_rate, len(context.layout.channels))
            require(properties[0] == 'pcm_s16le' and 0 < properties[1] <= 48000 and properties[2] in (1, 2))
        for packet in media.demux():
            require(packet.size <= 4 * 1024 ** 2)
            if packet.stream == video:
                for frame in packet.decode():
                    require(len(timeline) < 1800 and frame.width == width and frame.height == height)
                    require(frame.pts is not None and frame.time_base is not None and frame.time_base > 0)
                    pts = Fraction(frame.pts) * frame.time_base * 1000
                    duration = Fraction(getattr(frame, 'duration', 0)) * frame.time_base * 1000
                    require(pts.denominator == duration.denominator == 1 and pts >= 0 and duration > 0 and pts + duration <= 60000)
                    require(not timeline or pts >= sum(timeline[-1]))
                    timeline.append((int(pts), int(duration)))
            elif audio and packet.stream == audio and packet.size:
                packets += 1
                require(packets <= 10000 and packet.pts is not None and packet.dts is not None and packet.time_base is not None and packet.time_base > 0)
                require(packet.duration is not None)
                pts, dts, duration = [Fraction(v) * packet.time_base for v in (packet.pts, packet.dts, packet.duration)]
                require(0 <= pts == dts and duration > 0 and pts + duration <= 60)
                timing = json.dumps([str(v) for v in (pts, dts, duration)], separators=(',', ':')).encode('ascii')
                payload = bytes(packet)
                audio_hash.update(struct.pack('>QQ', len(timing), len(payload)))
                audio_hash.update(timing)
                audio_hash.update(payload)
        require(timeline)
    return (width, height, timeline, properties, packets, audio_hash.digest())

def main():
    require(sys.platform == 'linux' and os.getuid() == 10001 and sys.argv[1:] in (['2'], ['4']))
    resource.setrlimit(resource.RLIMIT_FSIZE, (128 * 1024 ** 2, 128 * 1024 ** 2))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    header = sys.stdin.buffer.read(4)
    require(len(header) == 4)
    length = struct.unpack('>I', header)[0]
    require(0 < length <= 32 * 1024 ** 2)
    with tempfile.TemporaryDirectory(dir='/tmp') as directory:
        source, target = Path(directory) / 'source.mkv', Path(directory) / 'target.mkv'
        with source.open('wb') as stream:
            copy_exact(sys.stdin.buffer, stream, length)
        with target.open('wb') as stream:
            count = 0
            while True:
                chunk = sys.stdin.buffer.read(65536)
                if not chunk:
                    break
                count += len(chunk)
                require(count <= 128 * 1024 ** 2)
                stream.write(chunk)
        require(count > 0)
        expected, actual = scan(source), scan(target, True)
        scale = int(sys.argv[1])
        require(actual[:2] == (expected[0] * scale, expected[1] * scale) and actual[2:] == expected[2:])
    print('RELAY_UPSCALE_VIDEO_OK')

try:
    main()
except Exception:
    sys.stderr.write('upscale_verification_failed\n')
    sys.exit(1)
`;

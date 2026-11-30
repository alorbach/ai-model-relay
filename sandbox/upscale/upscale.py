"""Offline CUDA prototype. Never run on the host; no Relay launch path exists.

The immutable image must contain reviewed PyAV/FFmpeg, Torch/CUDA, BasicSR,
Real-ESRGAN and the two pinned weights. No provisioning or downloads occur here.
"""
import hashlib
import json
import os
import struct
from fractions import Fraction
from pathlib import Path
import sys
import tempfile

INPUT_MAX = 32 * 1024 ** 2
OUTPUT_MAX = 128 * 1024 ** 2
FRAMES_MAX = 1800
DURATION_MAX = 60
MS = Fraction(1, 1000)
WEIGHTS = {
    2: ("RealESRGAN_x2plus.pth", "49fafd45f8fd7aa8d31ab2a22d14d91b536c34494a5cfe31eb5d89c2fa266abb"),
    4: ("RealESRGAN_x4plus.pth", "4fa0d38905f75ac06eb49a7951b426670021be3018265fd191d2125df9d682f1"),
}


def require(condition):
    if not condition:
        raise ValueError("upscale_contract_rejected")


def milliseconds(value):
    value = Fraction(value) * 1000
    require(value.denominator == 1 and 0 <= value <= DURATION_MAX * 1000)
    return int(value)


def timeline_entry(frame, previous):
    require(frame.pts is not None and frame.time_base is not None)
    pts = milliseconds(frame.pts * frame.time_base)
    duration = milliseconds(getattr(frame, "duration", 0) * frame.time_base)
    require(duration > 0 and pts + duration <= DURATION_MAX * 1000)
    require(previous is None or pts >= previous[0] + previous[1])
    return pts, duration


def copy_input(source, destination):
    count = 0
    while True:
        chunk = source.read(min(65536, INPUT_MAX - count + 1))
        if not chunk:
            break
        count += len(chunk)
        require(count <= INPUT_MAX)
        destination.write(chunk)
    require(count > 0)


def weight_digest(file):
    digest = hashlib.sha256()
    with file.open("rb") as stream:
        for chunk in iter(lambda: stream.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def audio_signature(digest, packet):
    require(packet.pts is not None and packet.dts is not None and packet.time_base is not None)
    # Stream-copy PCM only. Include exact timing and compressed packet bytes.
    require(packet.time_base > 0 and packet.duration is not None)
    pts, dts, duration = [Fraction(value) * packet.time_base
                          for value in (packet.pts, packet.dts, packet.duration)]
    # PCM has no decode-order reordering. Reject invalid DTS as well as PTS.
    require(duration > 0 and pts == dts and 0 <= pts and 0 <= dts)
    require(pts + duration <= DURATION_MAX and dts + duration <= DURATION_MAX)
    timing = json.dumps([str(value) for value in (pts, dts, duration)],
                        separators=(",", ":")).encode("ascii")
    payload = bytes(packet)
    require(0 < len(payload) <= 4 * 1024 ** 2)
    # Length framing prevents bytes that resemble timing JSON inside PCM data
    # from hiding changed packet boundaries, even with the same packet count.
    digest.update(b"relay-upscale-pcm-v1\0")
    digest.update(struct.pack(">QQ", len(timing), len(payload)))
    digest.update(timing)
    digest.update(payload)


def audio_contract(audio):
    context = audio.codec_context
    channels = len(context.layout.channels)
    require(context.name == "pcm_s16le" and 0 < context.sample_rate <= 48000 and 1 <= channels <= 2)
    return context.name, context.sample_rate, channels


def inspect_streams(container):
    streams = list(container.streams)
    videos = [stream for stream in streams if stream.type == "video"]
    audios = [stream for stream in streams if stream.type == "audio"]
    require(len(videos) == 1 and len(audios) <= 1 and len(streams) == 1 + len(audios))
    video = videos[0]
    require(video.codec_context.name in ("h264", "ffv1"))
    require(0 < video.width <= 512 and 0 < video.height <= 512)
    require(video.width % 2 == 0 and video.height % 2 == 0)
    if audios:
        audio_contract(audios[0])
    return video, audios[0] if audios else None


def transcode(source, destination, scale, enhance, av):
    timings, durations = [], {}
    audio_hash = hashlib.sha256()
    audio_packets = 0
    with av.open(str(source), format="matroska") as incoming:
        video, audio = inspect_streams(incoming)
        video.codec_context.thread_count = 2
        expected_audio = audio_contract(audio) if audio else None
        with av.open(str(destination), mode="w", format="matroska") as outgoing:
            encoded = outgoing.add_stream("libx264", rate=30)
            encoded.width, encoded.height = video.width * scale, video.height * scale
            encoded.pix_fmt = "yuv420p"
            encoded.time_base = MS
            encoded.codec_context.time_base = MS
            encoded.codec_context.max_b_frames = 0
            encoded.codec_context.thread_count = 2
            encoded.options = {"crf": "18", "preset": "fast", "bf": "0"}
            copied = outgoing.add_stream_from_template(audio) if audio else None

            def mux_video(packet):
                require(packet.pts is not None and packet.time_base is not None)
                pts = milliseconds(packet.pts * packet.time_base)
                require(pts in durations)
                duration = Fraction(durations[pts], 1000) / packet.time_base
                require(duration.denominator == 1)
                packet.duration = int(duration)
                outgoing.mux(packet)

            for packet in incoming.demux():
                require(packet.size <= 4 * 1024 ** 2)
                if packet.stream == video:
                    for frame in packet.decode():
                        require(len(timings) < FRAMES_MAX)
                        require(frame.width == video.width and frame.height == video.height)
                        timing = timeline_entry(frame, timings[-1] if timings else None)
                        timings.append(timing)
                        durations[timing[0]] = timing[1]
                        image, _ = enhance(frame.to_ndarray(format="bgr24", threads=2), outscale=scale)
                        require(image.shape == (encoded.height, encoded.width, 3))
                        result = av.VideoFrame.from_ndarray(image, format="bgr24")
                        result.pts, result.time_base = timing[0], MS
                        for encoded_packet in encoded.encode(result):
                            mux_video(encoded_packet)
                elif audio and packet.stream == audio and packet.size:
                    audio_packets += 1
                    require(audio_packets <= 10000)
                    audio_signature(audio_hash, packet)
                    packet.stream = copied
                    outgoing.mux(packet)
            require(timings)
            for packet in encoded.encode():
                mux_video(packet)
    require(destination.stat().st_size <= OUTPUT_MAX)
    # Fail closed on muxer rounding, dropped frames, changed duration, audio
    # repacketization or any other unproved preservation of the source timeline.
    actual, actual_audio = [], hashlib.sha256()
    actual_audio_packets = 0
    with av.open(str(destination), format="matroska") as check:
        v, a = inspect_output(check, video.width * scale, video.height * scale, expected_audio)
        v.codec_context.thread_count = 2
        for packet in check.demux():
            require(packet.size <= 4 * 1024 ** 2)
            if packet.stream == v:
                for frame in packet.decode():
                    require(len(actual) < FRAMES_MAX)
                    actual.append(timeline_entry(frame, actual[-1] if actual else None))
            elif a and packet.stream == a and packet.size:
                actual_audio_packets += 1
                require(actual_audio_packets <= 10000)
                audio_signature(actual_audio, packet)
    require(actual == timings and actual_audio_packets == audio_packets and actual_audio.digest() == audio_hash.digest())


def inspect_output(container, width, height, expected_audio):
    streams = list(container.streams)
    videos = [stream for stream in streams if stream.type == "video"]
    audios = [stream for stream in streams if stream.type == "audio"]
    has_audio = expected_audio is not None
    require(len(videos) == 1 and len(audios) == int(has_audio) and len(streams) == 1 + int(has_audio))
    require(videos[0].width == width and videos[0].height == height)
    context = videos[0].codec_context
    require(context.name == "h264" and getattr(getattr(context, "format", None), "name", None) == "yuv420p")
    if audios:
        require(audio_contract(audios[0]) == expected_audio)
    return videos[0], audios[0] if audios else None


def main():
    import resource
    require(sys.platform == "linux" and os.getuid() == 10001)
    require(os.environ.get("RELAY_UPSCALE_PROTOTYPE") == "offline-container-experiment")
    require(sys.argv[1:] in (["2"], ["4"]))
    scale = int(sys.argv[1])
    resource.setrlimit(resource.RLIMIT_FSIZE, (OUTPUT_MAX, OUTPUT_MAX))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    import av
    import torch
    require(torch.cuda.is_available())
    torch.set_num_threads(2)
    from basicsr.archs.rrdbnet_arch import RRDBNet
    from realesrgan import RealESRGANer
    weight_name, expected = WEIGHTS[scale]
    weight = Path("/opt/relay/models") / weight_name
    require(weight.is_file() and weight.stat().st_size <= 70 * 1024 ** 2 and weight_digest(weight) == expected)
    model = RRDBNet(num_in_ch=3, num_out_ch=3, num_feat=64, num_block=23, num_grow_ch=32, scale=scale)
    runner = RealESRGANer(scale=scale, model_path=str(weight), model=model, tile=128,
                         tile_pad=10, pre_pad=0, half=True, device=torch.device("cuda:0"))
    require(next(runner.model.parameters()).is_cuda)
    with tempfile.TemporaryDirectory(prefix="upscale-", dir="/tmp") as work:
        source, destination = Path(work) / "input.mkv", Path(work) / "output.mkv"
        with source.open("wb") as stream:
            copy_input(sys.stdin.buffer, stream)
        transcode(source, destination, scale, runner.enhance, av)
        # Nothing is released before the entire file has passed verification.
        with destination.open("rb") as stream:
            for chunk in iter(lambda: stream.read(65536), b""):
                sys.stdout.buffer.write(chunk)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.stderr.write("upscale_sandbox_failed\n")
        sys.exit(1)

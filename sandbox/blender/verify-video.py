# Clean media-only verifier. Never imports bpy, loads blend files or runs scenes.
import sys, os, json, subprocess
from video_checks import bounded_probe, verify_metadata
settings = json.loads(os.environ['RELAY_VERIFY_SETTINGS'])
size = 0
with open('/tmp/video.mp4', 'xb') as target:
    while True:
        block = sys.stdin.buffer.read(65536)
        if not block:
            break
        size += len(block)
        if size > 512 * 1024 * 1024:
            raise RuntimeError('Video limit')
        target.write(block)
if not size:
    raise RuntimeError('Missing video')
probe = bounded_probe(['/usr/bin/ffprobe', '-v', 'error', '-count_frames', '-show_frames', '-show_entries',
    'stream=codec_type,codec_name,pix_fmt,width,height,nb_read_frames,r_frame_rate,avg_frame_rate,time_base,start_time,duration:'
    'frame=media_type,best_effort_timestamp_time,pts_time,pkt_duration_time,duration_time:frame_side_data=',
    '-of', 'json', '/tmp/video.mp4'])
verify_metadata(probe, settings)
subprocess.run(['/usr/bin/ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-xerror', '-err_detect', 'explode',
    '-threads', '2', '-i', '/tmp/video.mp4', '-map', '0:v:0', '-an', '-f', 'null', '-'], check=True, timeout=120,
    stdout=subprocess.DEVNULL)
print('RELAY_VIDEO_OK', flush=True)

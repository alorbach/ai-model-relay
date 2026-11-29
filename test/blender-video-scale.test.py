import importlib.util
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('checks', pathlib.Path(__file__).resolve().parents[1] / 'sandbox/blender/video-checks.py')
checks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checks)

class ScaleChecks(unittest.TestCase):
    settings = dict(width=64, height=64, fps=30, frame_start=1, frame_end=3600, frame_step=1)
    streams = [dict(codec_type='video', codec_name='h264', pix_fmt='yuv420p', width=64, height=64,
                    nb_read_frames='3600', r_frame_rate='30/1', avg_frame_rate='30/1', time_base='1/15360', start_time='0', duration='120')]

    def command(self, body):
        return [sys.executable, '-c', body]

    def test_3600_incremental_frames(self):
        body = "for i in range(3600): print(f'media_type=video|pts={i*512}|best_effort_timestamp={i*512}|pkt_dts={i*512}|best_effort_timestamp_time={i/30:.6f}|duration_time=0.033333|')"
        checks.verify_frame_probe(self.command(body), self.settings, self.streams)
        # Decode timestamps have their own origin, including negative DTS.
        checks.verify_frame_probe(self.command(body.replace('pkt_dts={i*512}', 'pkt_dts={(i-2)*512}')), self.settings, self.streams)
        with self.assertRaises(RuntimeError):
            checks.verify_frame_probe(self.command(body.replace('pkt_dts={i*512}', 'pkt_dts={i*512 + (2 if i == 1 else 0)}')), self.settings, self.streams)
        for replacement in ['pts={i*512+1}', 'best_effort_timestamp={i*512+1}', 'duration_time=0.040000']:
            old = replacement.split('=')[0] + '='
            if replacement.startswith('duration_time'):
                bad = body.replace('duration_time=0.033333', replacement)
            else:
                bad = body.replace(old + '{i*512}', replacement)
            with self.assertRaises(RuntimeError):
                checks.verify_frame_probe(self.command(bad), self.settings, self.streams)
        with self.assertRaises(RuntimeError):
            checks.verify_frame_probe(self.command(body.replace('range(3600)', 'range(3601)')), self.settings, self.streams)

    def test_fractional_timebase_rounding_without_drift(self):
        for fps in (23, 29, 59):
            settings = dict(self.settings, fps=fps, frame_end=fps * 2)
            streams = [dict(self.streams[0], nb_read_frames=str(fps * 2), r_frame_rate=str(fps), avg_frame_rate=str(fps), duration='2', time_base='1/1000')]
            body = f"for i in range({fps * 2}): print(f'media_type=video|pts={{round(i*1000/{fps})}}|best_effort_timestamp={{round(i*1000/{fps})}}|pkt_dts={{round((i-2)*1000/{fps})}}|best_effort_timestamp_time={{round(i*1000/{fps})/1000:.6f}}|duration_time={{(round((i+1)*1000/{fps})-round(i*1000/{fps}))/1000:.6f}}')"
            checks.verify_frame_probe(self.command(body), settings, streams)
            # Two ticks and accumulating drift cannot hide behind rounding.
            for malformed in [body.replace(f'pts={{round(i*1000/{fps})}}', f'pts={{round(i*1000/{fps})+2}}'), body.replace(f'pkt_dts={{round((i-2)*1000/{fps})}}', f'pkt_dts={{round((i-2)*1000/{fps})+i}}')]:
                with self.assertRaises(RuntimeError):
                    checks.verify_frame_probe(self.command(malformed), settings, streams)

    def test_coarse_timebase_durations_are_positive_exact_ticks(self):
        settings = dict(self.settings, fps=60, frame_end=3)
        streams = [dict(self.streams[0], nb_read_frames='3', r_frame_rate='60', avg_frame_rate='60', duration='0.05', time_base='1/60')]
        body = "for i in range(3): print(f'media_type=video|pts={i}|best_effort_timestamp={i}|pkt_dts={i}|best_effort_timestamp_time={i/60:.6f}|duration=1|duration_time=0.016667')"
        checks.verify_frame_probe(self.command(body), settings, streams)
        for ticks, duration in ((0, '0'), (2, '0.033333')):
            for malformed in (body.replace('duration=1', f'duration={ticks}'), body.replace('duration_time=0.016667', f'duration_time={duration}')):
                with self.assertRaises(RuntimeError):
                    checks.verify_frame_probe(self.command(malformed), settings, streams)

    def test_line_and_wallclock_bounds(self):
        for body in ["print('x'*5000)", "import time;time.sleep(10)", "for i in range(8000): print('')"]:
            with self.assertRaises((RuntimeError, ValueError)):
                checks.verify_frame_probe(self.command(body), self.settings, self.streams, timeout=0.1)

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'ffmpeg/ffprobe unavailable')
    def test_real_h264_compact_side_data(self):
        for fps in (23, 29, 30, 59):
            settings = dict(self.settings, fps=fps, frame_end=fps*3)
            with tempfile.TemporaryDirectory() as root:
                target = str(pathlib.Path(root) / 'video.mp4')
                subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', f'testsrc2=s=64x64:r={fps}', '-frames:v', str(fps*3), '-c:v', 'libx264', '-bf', '3', '-g', '30', '-video_track_timescale', '1000', '-pix_fmt', 'yuv420p', target], check=True)
                probe = checks.bounded_probe(['ffprobe', '-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,codec_name,pix_fmt,width,height,nb_read_frames,r_frame_rate,avg_frame_rate,time_base,start_time,duration', '-of', 'json', target])
                packets = checks.bounded_probe(['ffprobe', '-v', 'error', '-show_packets', '-show_frames', '-show_entries', 'packet=pts,dts:frame=pict_type', '-of', 'json', target])
                records = packets['packets_and_frames']
                self.assertTrue(any(record.get('pict_type') == 'B' for record in records))
                self.assertTrue(any(record.get('pts') != record.get('dts') for record in records if record.get('type') == 'packet'))
                checks.verify_frame_probe(['ffprobe', '-v', 'error', '-show_frames', '-show_entries', 'frame=media_type,best_effort_timestamp,best_effort_timestamp_time,pts,pts_time,pkt_dts,pkt_duration,pkt_duration_time,duration,duration_time:frame_side_data=', '-of', 'compact=p=0:nk=0', target], settings, probe['streams'])

if __name__ == '__main__':
    unittest.main()

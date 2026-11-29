import copy
import importlib.util
import pathlib
import sys
import unittest

source = pathlib.Path(__file__).resolve().parents[1] / 'sandbox' / 'blender' / 'video-checks.py'
spec = importlib.util.spec_from_file_location('video_checks', source)
checks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checks)


class VideoChecks(unittest.TestCase):
    def setUp(self):
        self.settings = dict(width=64, height=64, fps=30, frame_start=1, frame_end=3, frame_step=1)
        self.probe = dict(streams=[dict(codec_type='video', codec_name='h264', pix_fmt='yuv420p', width=64,
                                      height=64, nb_read_frames='3', r_frame_rate='30/1', avg_frame_rate='30/1',
                                      time_base='1/15360', start_time='0.000000', duration='0.100000')],
                          frames=[dict(media_type='video', best_effort_timestamp_time=format(index / 30, '.6f'),
                                       pts_time=format(index / 30, '.6f'), pkt_duration_time='0.033333')
                                  for index in range(3)])

    def test_exact_cadence_and_microsecond_rounding(self):
        checks.verify_metadata(self.probe, self.settings)

    def test_nominal_rate_does_not_hide_variable_cadence(self):
        mutations = [lambda p: p['streams'][0].update(avg_frame_rate='15/1'),
                     lambda p: p['streams'][0].update(duration='0.100200'),
                     lambda p: p['streams'][0].update(start_time='0.020000'),
                     lambda p: p['frames'][1].update(best_effort_timestamp_time='0.040000'),
                     lambda p: p['frames'][1].update(pts_time='0.040000'),
                     lambda p: p['frames'][1].update(pkt_duration_time='0.050000')]
        for mutate in mutations:
            probe = copy.deepcopy(self.probe)
            mutate(probe)
            with self.assertRaises(RuntimeError):
                checks.verify_metadata(probe, self.settings)

    def test_subprocess_output_is_bounded_during_read(self):
        with self.assertRaisesRegex(RuntimeError, 'Probe output limit'):
            checks.bounded_probe([sys.executable, '-c', "import os,sys;sys.stderr=open(os.devnull,'w');os.write(1,b'x'*1000000)"], maximum=1024)
        self.assertEqual(checks.bounded_probe([sys.executable, '-c', 'print(\'{"ok":true}\')'], maximum=1024), {'ok': True})

    def test_subprocess_deadline(self):
        with self.assertRaisesRegex(RuntimeError, 'timed out'):
            checks.bounded_probe([sys.executable, '-c', 'import time;time.sleep(10)'], maximum=1024, timeout=0.05)


if __name__ == '__main__':
    unittest.main()

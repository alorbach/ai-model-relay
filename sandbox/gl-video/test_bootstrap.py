import contextlib
import io
import json
import os
import stat
import struct
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

import bootstrap


class WorkerTests(unittest.TestCase):
    def test_copy_only_accepts_matching_stereo_tracks(self):
        track = dict(codec_name='aac', profile='LC', sample_rate='48000', channels=2,
                     start_time='0', duration='10')
        with mock.patch.object(bootstrap.subprocess, 'run') as probe:
            probe.return_value.returncode = 0
            for patch in [{}, {'codec_name': 'opus'}, {'channels': 1}, {'duration': '9'},
                          {'start_time': '0.1'}, {'profile': 'HE-AAC'}, {'sample_rate': '44100'}]:
                probe.return_value.stdout = json.dumps({'streams': [track | patch]})
                args = ('output.mp4', 'mov', {}, float('inf'), 10)
                if not patch or 'codec_name' in patch:
                    self.assertEqual(bootstrap.check_copy_audio(*args), patch.get('codec_name', 'aac'))
                else:
                    with self.assertRaises(bootstrap.WorkerError):
                        bootstrap.check_copy_audio(*args)

    def test_header_leaves_archive_bytes_in_stream(self):
        header = {'width': 3840, 'height': 2160, 'fps': 60, 'entrypoint': 'src/main.py',
                  'params': {'theme': 'night'}, 'duration_sec': 0.5}
        payload = json.dumps(header).encode()
        stream = io.BytesIO(struct.pack('>Q', len(payload)) + payload + b'archive')
        settings = bootstrap.read_settings(stream)
        self.assertEqual(settings['output_format'], 'mp4')
        self.assertEqual(settings['params'], header['params'])
        self.assertEqual(stream.read(), b'archive')

    def test_fragment_shader_setting_is_a_canonical_wgl_only_path(self):
        header = {'width': 2, 'height': 2, 'fps': 60, 'entrypoint': 'main.py', 'duration_sec': 1}

        def settings_with(name, prepare_wgl):
            payload = json.dumps(header | {'fragment_shader': name}).encode()
            stream = io.BytesIO(struct.pack('>Q', len(payload)) + payload)
            return bootstrap.read_settings(stream, prepare_wgl)

        for name in ('shaders/scene.frag', 'scene.glsl'):
            with self.subTest(name=name):
                self.assertEqual(settings_with(name, True)['fragment_shader'], name)
                with self.assertRaisesRegex(bootstrap.WorkerError, 'requires WGL'):
                    settings_with(name, False)
        for name in (None, '', ['scene.frag'], 'scene.FRAG', 'scene.glsl/', '/scene.frag',
                     'C:/scene.frag', 'shaders\\scene.frag', '../scene.frag', 'shaders/../scene.frag',
                     'shaders/./scene.frag', 'shaders//scene.frag', 'bad\0.frag', 'a' * 513 + '.frag'):
            with self.subTest(name=name), self.assertRaises(bootstrap.WorkerError):
                settings_with(name, True)

    def test_plan_version_is_wgl_only_and_defaults_to_v1(self):
        header = {'width': 2, 'height': 2, 'fps': 60, 'entrypoint': 'main.py', 'duration_sec': 1}

        def read(overrides, prepare_wgl):
            payload = json.dumps(header | overrides).encode()
            return bootstrap.read_settings(io.BytesIO(struct.pack('>Q', len(payload)) + payload), prepare_wgl)

        self.assertEqual(read({}, True)['plan_version'], 1)
        self.assertEqual(read({'plan_version': 2}, True)['plan_version'], 2)
        self.assertNotIn('plan_version', read({}, False))
        with self.assertRaisesRegex(bootstrap.WorkerError, 'requires WGL'):
            read({'plan_version': 2}, False)
        for value in (0, 3, True, 2.0, '2', None):
            with self.subTest(value=value), self.assertRaisesRegex(bootstrap.WorkerError, 'invalid plan_version'):
                read({'plan_version': value}, True)

    def test_post_shader_requires_v2_primary_and_safe_relative_path(self):
        header = {'width': 2, 'height': 2, 'fps': 60, 'entrypoint': 'main.py', 'duration_sec': 1}
        def read(overrides, prepare=True):
            data = json.dumps(header | overrides).encode()
            return bootstrap.read_settings(io.BytesIO(struct.pack('>Q', len(data)) + data), prepare)

        valid = {'plan_version': 2, 'fragment_shader': 'scene.frag', 'post_fragment_shader': 'post/bloom.glsl'}
        self.assertEqual(read(valid)['post_fragment_shader'], 'post/bloom.glsl')
        for overrides, prepare in ((valid, False), (valid | {'plan_version': 1}, True),
                                   ({'post_fragment_shader': 'post.frag'}, True),
                                   ({'plan_version': 2, 'post_fragment_shader': 'post.frag'}, True)):
            with self.subTest(overrides=overrides, prepare=prepare), self.assertRaises(bootstrap.WorkerError):
                read(overrides, prepare)
        for name in (None, '', ['post.frag'], '/post.frag', '../post.frag', 'post\\bloom.frag',
                     'x/./post.frag', 'post.FRAG', 'a' * 513 + '.frag'):
            with self.subTest(name=name), self.assertRaises(bootstrap.WorkerError):
                read(valid | {'post_fragment_shader': name})

    def test_extracts_regular_project_without_trusting_archive_modes(self):
        archive = io.BytesIO()
        shader_name = 'shaders/scene.frag'
        shader = b'#version 330 core\r\n\tvoid main() {}\n'
        with zipfile.ZipFile(archive, 'w') as bundle:
            script = zipfile.ZipInfo('src/main.py')
            script.external_attr = (stat.S_IFREG | 0o777) << 16
            bundle.writestr(script, 'print("hello")')
            bundle.writestr(shader_name, shader)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / 'src'
            try:
                path = bootstrap.extract_project(archive, root, 'src/main.py')
                self.assertEqual(path.read_text(), 'print("hello")')
                self.assertFalse(path.stat().st_mode & stat.S_IWUSR)
                self.assertFalse((root / shader_name).stat().st_mode & stat.S_IWUSR)
                self.assertEqual(bootstrap.read_fragment_shader(root, shader_name), shader)
            finally:
                for path in (root, root / 'src', root / 'src/main.py', root / 'shaders', root / shader_name):
                    path.chmod(0o700)

    def test_fragment_shader_requires_a_regular_file_with_bounded_ascii_source(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / 'scene.frag'
            with self.assertRaisesRegex(bootstrap.WorkerError, 'missing'):
                bootstrap.read_fragment_shader(root, path.name)
            path.mkdir()
            with self.assertRaisesRegex(bootstrap.WorkerError, 'regular file'):
                bootstrap.read_fragment_shader(root, path.name)
            path.rmdir()
            limit = bootstrap.MAX_FRAGMENT_SHADER
            data = b' ' * limit
            path.write_bytes(data)
            self.assertEqual(bootstrap.read_fragment_shader(root, path.name), data)
            for invalid in (b'', data + b' ', b'abc\0', b'abc\v', b'abc\x7f', b'abc\xc3\xa9'):
                with self.subTest(size=len(invalid), prefix=invalid[:8]):
                    path.write_bytes(invalid)
                    with self.assertRaises(bootstrap.WorkerError):
                        bootstrap.read_fragment_shader(root, path.name)

    def test_main_snapshots_both_shaders_before_project_runs(self):
        settings = {'width': 2, 'height': 2, 'fps': 1, 'duration_sec': 1, 'timeout_sec': 10,
                    'output_format': 'mp4', 'entrypoint': 'main.py', 'params': {}, 'plan_version': 2,
                    'fragment_shader': 'scene.frag', 'post_fragment_shader': 'post.frag'}
        with tempfile.TemporaryDirectory() as directory:
            job = Path(directory) / 'job'
            project = job / 'src'
            output = Path(directory) / 'output'
            output.mkdir()
            def receive(source, archive, limit):
                archive.write_bytes(b'archive')
            def extract(*args):
                project.mkdir()
                (project / 'scene.frag').write_bytes(b'scene')
                (project / 'post.frag').write_bytes(b'post')
                return project / 'main.py'
            def run(*args):
                (project / 'scene.frag').write_bytes(b'changed scene')
                (project / 'post.frag').write_bytes(b'changed post')
            with mock.patch.object(bootstrap, 'JOB', job), mock.patch.object(bootstrap, 'OUTPUT', output), \
                    mock.patch.object(bootstrap, 'assert_isolation'), \
                    mock.patch.object(bootstrap, 'read_settings', return_value=settings), \
                    mock.patch.object(bootstrap, 'receive_archive', side_effect=receive), \
                    mock.patch.object(bootstrap, 'extract_project', side_effect=extract), \
                    mock.patch.object(bootstrap, 'run_project', side_effect=run), \
                    mock.patch.object(bootstrap, 'stream_wgl_plan_v2') as stream, \
                    mock.patch.object(bootstrap.sys, 'stdin', mock.Mock(buffer=io.BytesIO())), \
                    mock.patch.object(bootstrap.sys, 'stdout', mock.Mock(buffer=io.BytesIO())), \
                    contextlib.redirect_stderr(io.StringIO()):
                try:
                    bootstrap.main(True)
                    self.assertEqual(stream.call_args.args[-2:], (b'scene', b'post'))
                finally:
                    job.chmod(0o700)
                    output.chmod(0o700)

    def test_rejects_bad_zip_members(self):
        for name, mode in [('a.py', stat.S_IFLNK), ('../a.py', stat.S_IFREG),
                           ('/a.py', stat.S_IFREG), ('dir\\a.py', stat.S_IFREG)]:
            with self.subTest(name=name, mode=mode), tempfile.TemporaryDirectory() as directory:
                archive = io.BytesIO()
                with zipfile.ZipFile(archive, 'w') as bundle:
                    item = zipfile.ZipInfo(name)
                    item.orig_filename = name
                    item.filename = name
                    item.external_attr = mode << 16
                    bundle.writestr(item, '/job/params.json')
                with self.assertRaises(bootstrap.WorkerError):
                    bootstrap.extract_project(archive, Path(directory) / 'src', 'a.py')

    def test_renderer_filter(self):
        self.assertTrue(bootstrap.renderer_is_nvidia('NVIDIA GeForce RTX 3060', 'NVIDIA Corporation'))
        self.assertTrue(bootstrap.renderer_is_nvidia('D3D12 (NVIDIA GeForce RTX 3060)', 'Microsoft Corporation'))
        self.assertFalse(bootstrap.renderer_is_nvidia('llvmpipe (LLVM 15.0.6)', 'Mesa'))
        self.assertFalse(bootstrap.renderer_is_nvidia('NVIDIA fake\nPROGRESS 9/9', 'NVIDIA Corporation'))

    def test_wgl_mode_comes_from_worker_argument(self):
        settings = {'width': 3840, 'height': 2160, 'fps': 60, 'duration_sec': 1,
                    'output_format': 'mp4', 'params': {'RELAY_GL_VIDEO_MODE': 'wgl-plan'},
                    'fragment_shader': 'shaders/scene.frag'}
        standard = bootstrap.worker_options(settings)['env']
        prepare = bootstrap.worker_options(settings, prepare_wgl=True)['env']
        self.assertNotIn('RELAY_GL_VIDEO_MODE', standard)
        self.assertEqual(prepare['RELAY_GL_VIDEO_MODE'], 'wgl-plan')
        self.assertEqual(prepare['RELAY_GL_VIDEO_PLAN_VERSION'], '1')
        self.assertEqual(bootstrap.worker_options(settings | {'plan_version': 2}, True)['env']
                         ['RELAY_GL_VIDEO_PLAN_VERSION'], '2')
        self.assertNotIn('NVIDIA_DRIVER_CAPABILITIES', prepare)
        self.assertEqual(prepare['RELAY_GL_VIDEO_DURATION_SEC'], '1')
        self.assertNotIn('shaders/scene.frag', prepare.values())

    def test_wgl_plan_layout_rounds_half_frames_and_samples_up(self):
        settings = {'width': 2, 'height': 2, 'fps': 8, 'duration_sec': 0.1875, 'output_format': 'mp4'}
        self.assertEqual(bootstrap.wgl_plan_layout(settings), (2, 8 + 16 + 18000))
        settings |= {'fps': 60, 'duration_sec': 7 / 256}
        self.assertEqual(bootstrap.wgl_plan_layout(settings), (2, 8 + 16 + 2626))

    def test_wgl_plan_layout_restricts_duration_and_output_format(self):
        settings = {'width': 3840, 'height': 2160, 'fps': 60, 'duration_sec': 600, 'output_format': 'mp4'}
        self.assertEqual(bootstrap.wgl_plan_layout(settings)[0], 36000)
        for invalid in ({'duration_sec': 600.01}, {'duration_sec': 0.001}, {'output_format': 'segments_zip'}):
            with self.subTest(settings=invalid), self.assertRaises(bootstrap.WorkerError):
                bootstrap.wgl_plan_layout(settings | invalid)

    def test_wgl_plan_validates_before_streaming(self):
        tail = bytes(range(16)) + struct.pack('<h', -512)
        valid = struct.pack('<2f', 0, 1) + tail
        shader = b'#version 330 core\r\n\tvoid main() {}'
        invalid = [valid[:-1], valid + b'\0']
        for value in (float('nan'), float('inf'), -0.01, 1.01):
            invalid.append(struct.pack('<2f', 0, value) + tail)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'plan.bin'
            path.write_bytes(valid)
            try:
                path.chmod(0o444)
                stream = io.BytesIO()
                bootstrap.stream_wgl_plan(path, (2, len(valid)), stream)
                self.assertEqual(stream.getvalue(), valid)
                stream = io.BytesIO()
                bootstrap.stream_wgl_plan(path, (2, len(valid)), stream, shader)
                self.assertEqual(stream.getvalue(), valid + struct.pack('<I', len(shader)) + shader)
                for data in invalid:
                    with self.subTest(data=data):
                        path.chmod(0o644)
                        path.write_bytes(data)
                        path.chmod(0o444)
                        stream = io.BytesIO()
                        with self.assertRaises(bootstrap.WorkerError):
                            bootstrap.stream_wgl_plan(path, (2, len(valid)), stream, shader)
                        self.assertEqual(stream.getvalue(), b'')
            finally:
                path.chmod(0o644)

    def test_wgl_plan_v2_validates_header_descriptors_frames_and_size_before_streaming(self):
        duration = 0.125
        frames = 2
        textures = [(1, 2, 0), (3, 1, 15)]
        descriptors = b''.join(struct.pack('<III', *texture) for texture in textures)
        bass = struct.pack('<2f', 0.0, 1.0)
        data = struct.pack('<32f', *range(-16, 16))
        rgba = bytes(range(20))
        shader = b'#version 330 core\n'
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'plan.bin'
            try:
                for rate in (44100, 48000):
                    with self.subTest(rate=rate):
                        samples = 5513 if rate == 44100 else 6000
                        pcm = struct.pack('<hh', -123, 123) * samples
                        plan = struct.pack('<4sII', b'GLV2', rate, len(textures)) + descriptors + bass + data + rgba + pcm
                        path.write_bytes(plan)
                        path.chmod(0o444)
                        stream = io.BytesIO()
                        bootstrap.stream_wgl_plan_v2(path, frames, duration, stream, shader)
                        self.assertEqual(stream.getvalue(), plan + struct.pack('<I', len(shader)) + shader)
                        post = b'#version 330 core\n// post\n'
                        stream = io.BytesIO()
                        bootstrap.stream_wgl_plan_v2(path, frames, duration, stream, shader, post)
                        self.assertEqual(stream.getvalue(), plan + struct.pack('<I', len(shader)) + shader
                                         + struct.pack('<I', len(post)) + post)
                        stream = io.BytesIO()
                        with self.assertRaises(bootstrap.WorkerError):
                            bootstrap.stream_wgl_plan_v2(path, frames, duration, stream, None, post)
                        self.assertEqual(stream.getvalue(), b'')
                        path.chmod(0o644)

                for offset, replacement in ((0, b'GLV1'), (4, struct.pack('<I', 32000)),
                                            (8, struct.pack('<I', 0)), (8, struct.pack('<I', 9)),
                                            (12, struct.pack('<I', 0)), (16, struct.pack('<I', 8193)),
                                            (20, struct.pack('<I', 16)), (36, struct.pack('<f', 1.1)),
                                            (40, struct.pack('<f', float('nan'))), (44, struct.pack('<f', float('inf'))),
                                            (len(plan) - 1, b''), (len(plan), b'\0')):
                    with self.subTest(offset=offset, replacement=replacement):
                        path.write_bytes(plan[:offset] + replacement + plan[offset + max(len(replacement), 1):])
                        path.chmod(0o444)
                        stream = io.BytesIO()
                        with self.assertRaises(bootstrap.WorkerError):
                            bootstrap.stream_wgl_plan_v2(path, frames, duration, stream)
                        self.assertEqual(stream.getvalue(), b'')
                        path.chmod(0o644)
            finally:
                path.chmod(0o644)

    def test_wgl_plan_v2_maximum_texture_layout_uses_a_bounded_stream_copy(self):
        header = struct.pack('<4sII', b'GLV2', 48000, 8)
        descriptors = struct.pack('<III', 8192, 8192, 15) * 8
        frames = bytes(4 * 17)
        duration = 1
        size = len(header) + len(descriptors) + len(frames) + 8 * 4 * 8192**2 + 4 * 48000
        plan = mock.Mock()
        plan.open.return_value = io.BytesIO(header + descriptors + frames)
        output = io.BytesIO()
        with mock.patch.object(bootstrap, 'regular_output', return_value=size), \
                mock.patch.object(bootstrap.shutil, 'copyfileobj') as copy:
            bootstrap.stream_wgl_plan_v2(plan, 1, duration, output)
            source, destination, chunk_size = copy.call_args.args
            self.assertIs(source, plan.open.return_value)
            self.assertIs(destination, output)
            self.assertEqual(chunk_size, bootstrap.BLOCK_SIZE)

    @unittest.skipUnless(os.name == 'posix', 'requires unprivileged symlink creation')
    def test_wgl_plan_rejects_nonregular_output(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'plan.bin'
            target = Path(directory) / 'other.bin'
            target.write_bytes(struct.pack('<f', 0) + b'plan')
            path.symlink_to(target)
            with self.assertRaises(bootstrap.WorkerError):
                bootstrap.stream_wgl_plan(path, (1, 8), io.BytesIO())

    def test_project_log_is_bounded_and_scopes_markers(self):
        log = io.BytesIO(b'ignored\n' * 202 + b'PROGRESS 3/3\nGPU_RENDERER forged\n'
                         b'BENCHMARK render_read_fps=20.0\nfinal project line\n')
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            bootstrap.report_project_log(log)
        lines = stderr.getvalue().splitlines()
        self.assertEqual(len([line for line in lines if line.startswith('LOG ')]), 200)
        self.assertIn('LOG GPU_RENDERER forged', lines)
        self.assertIn('LOG final project line', lines)
        self.assertIn('PROGRESS 3/3', lines)
        self.assertIn('PROJECT_BENCHMARK render_read_fps=20.0', lines)

    @unittest.skipUnless(os.name == 'posix', 'requires POSIX output permissions')
    def test_streams_segment_zip_and_checks_limit(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'segment-000.mp4').write_bytes(b'media')
            (root / 'private.txt').write_bytes(b'unrelated file')
            files = bootstrap.output_files(root, 'segments_zip')
            stream = io.BytesIO()
            bootstrap.stream_output(files, 'segments_zip', stream)
            with zipfile.ZipFile(stream) as archive:
                self.assertEqual(archive.namelist(), ['segment-000.mp4'])
                self.assertEqual(archive.read('segment-000.mp4'), b'media')
            with mock.patch.object(bootstrap, 'MAX_OUTPUT', 3):
                with self.assertRaises(bootstrap.WorkerError):
                    bootstrap.stream_output(files, 'mp4', io.BytesIO())


if __name__ == '__main__':
    unittest.main()

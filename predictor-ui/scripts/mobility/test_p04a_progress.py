"""Regression tests for Windows progress-file replacement and failure reporting."""
import contextlib
import errno
import io
import json
import os
from pathlib import Path
import signal
import tempfile
import threading
import types
import unittest
from unittest.mock import patch

import run_mobility_ui as ui


def denied(code=5):
    error = PermissionError(errno.EACCES, 'simulated Windows file lock')
    error.winerror = code
    return error


class ProgressTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.session = Path(self.temp.name)
        self.path = self.session / 'progress.json'
        self.previous = {'stage': 'PREPARING', 'untouched': True}
        self.path.write_text(json.dumps(self.previous), encoding='utf-8')

    def test_complete_snapshots_and_stale_fixed_temp_are_preserved(self):
        stale = self.session / 'progress.tmp'
        stale.write_text('preserved evidence', encoding='utf-8')
        for i in range(3):
            ui.write_progress(self.path, {'stage': 'RUNNING', 'counter': i, 'label': '进度'})
            self.assertEqual(json.loads(self.path.read_text(encoding='utf-8'))['counter'], i)
        self.assertEqual(stale.read_text(), 'preserved evidence')
        self.assertEqual(list(self.session.glob('progress-*.tmp')), [])

    def test_transient_windows_access_and_sharing_errors_recover_atomically(self):
        real_replace = os.replace
        for code in (5, 32, 33):
            with self.subTest(winerror=code):
                self.path.write_text(json.dumps(self.previous), encoding='utf-8')
                calls = []
                def replace(src, dest):
                    self.assertEqual(json.loads(self.path.read_text()), self.previous)
                    # The candidate is already complete and closed, even during contention.
                    self.assertEqual(json.loads(Path(src).read_text())['stage'], 'RUNNING')
                    calls.append(src)
                    if len(calls) < 3:
                        raise denied(code)
                    return real_replace(src, dest)
                with patch.object(ui.os, 'replace', side_effect=replace), patch.object(ui.time, 'sleep') as sleep:
                    ui.write_progress(self.path, {'stage': 'RUNNING'})
                self.assertEqual(len(calls), 3)
                self.assertEqual(sleep.call_count, 2)
                self.assertEqual(json.loads(self.path.read_text()), {'stage': 'RUNNING'})
                self.assertEqual(list(self.session.glob('progress-*.tmp')), [])

    def test_permanent_denial_is_bounded_and_keeps_previous_valid_json(self):
        with patch.object(ui.os, 'replace', side_effect=denied()) as replace, patch.object(ui.time, 'sleep') as sleep:
            with self.assertRaises(PermissionError):
                ui.write_progress(self.path, {'stage': 'COMPLETE'})
        self.assertEqual(replace.call_count, len(ui.PROGRESS_RETRY_DELAYS)+1)
        self.assertAlmostEqual(sum(c.args[0] for c in sleep.call_args_list), 3.375)
        self.assertEqual(json.loads(self.path.read_text()), self.previous)
        self.assertEqual(list(self.session.glob('progress-*.tmp')), [])

    def test_unrelated_io_errors_are_not_retried(self):
        for code in (errno.ENOSPC, errno.ENOENT, errno.EIO):
            with self.subTest(errno=code), patch.object(ui.os, 'replace', side_effect=OSError(code, 'disk error')), patch.object(ui.time, 'sleep') as sleep:
                with self.assertRaises(OSError):
                    ui.write_progress(self.path, {'stage': 'RUNNING'})
                sleep.assert_not_called()
        self.assertEqual(json.loads(self.path.read_text()), self.previous)

    def test_invalid_json_never_replaces_current_snapshot(self):
        with self.assertRaises(ValueError):
            ui.write_progress(self.path, {'value': float('nan')})
        self.assertEqual(json.loads(self.path.read_text()), self.previous)
        self.assertEqual(list(self.session.glob('progress-*.tmp')), [])

    def test_failure_publication_retains_primary_error_when_progress_is_locked(self):
        state = {}
        error_log = io.StringIO()
        with patch.object(ui, 'write_progress', side_effect=denied()), contextlib.redirect_stderr(error_log):
            ui.publish_progress(self.session, state, 'FAILED', error='PRIMARY_MODEL_FAILURE')
        self.assertEqual(state['error'], 'PRIMARY_MODEL_FAILURE')
        self.assertIn('Mobility UI run failed: PRIMARY_MODEL_FAILURE', error_log.getvalue())
        self.assertIn('Could not publish FAILED progress', error_log.getvalue())

    def test_cancellation_is_not_replaced_by_a_progress_write_failure(self):
        state = {}
        with patch.object(ui, 'write_progress', side_effect=denied()), contextlib.redirect_stderr(io.StringIO()):
            ui.publish_progress(self.session, state, 'CANCELLED')
        self.assertEqual(state['stage'], 'CANCELLED')

    def fake_run_setup(self):
        root = self.session / 'project'
        (root/'simulator/target/classes').mkdir(parents=True)
        (root/'simulator/target/dissect-cf-fog-1.0.0-SNAPSHOT-jar-with-dependencies.jar').write_bytes(b'test')
        config = self.session/'config.json'
        cfg = dict(devices=15, minutes=480, workers=4, workerThreads=1, drainMinutes=1440,
                   strategy='nomadic', loadProfile='debug', loadEpochs=40,
                   loadModels=['LSTM', 'TCN', 'GRU', 'PatchTST'], models=[], seed=43)
        config.write_text(json.dumps(cfg))
        args = ['--config', str(config), '--session', str(self.session), '--project-root', str(root)]
        for sig in (signal.SIGTERM, signal.SIGINT):
            self.addCleanup(signal.signal, sig, signal.getsignal(sig))
        return args

    def test_ui_entry_survives_the_reported_preparing_replace_race(self):
        args = self.fake_run_setup()
        actual_replace = os.replace
        calls = 0
        stages = []
        def replace(src, dest):
            nonlocal calls
            calls += 1
            if calls in (2, 3):  # The second PREPARING update, like the user log.
                raise denied()
            actual_replace(src, dest)
        def run(argv, scenario_override, progress):
            self.assertEqual(argv[argv.index('--load-profile')+1], 'debug')
            for stage in ('PREPARING', 'RUNNING', 'AUDITING', 'COMPLETE'):
                progress(stage, output='finished-result' if stage == 'COMPLETE' else None)
                stages.append(stage)
            return 0
        with patch.object(ui, 'validate_config', side_effect=lambda x: x), patch.object(ui, 'scenario_text', return_value='seed=43\n'), \
             patch.dict('sys.modules', {'run_mobility_multi': types.SimpleNamespace(main=run)}), \
             patch.object(ui.os, 'replace', side_effect=replace), patch.object(ui.time, 'sleep'), patch.dict(os.environ):
            self.assertEqual(ui.main(args), 0)
        self.assertEqual(stages, ['PREPARING', 'RUNNING', 'AUDITING', 'COMPLETE'])
        self.assertEqual(json.loads(self.path.read_text())['output'], 'finished-result')

    def test_ui_entry_keeps_nonzero_exit_and_original_runner_failure(self):
        args = self.fake_run_setup()
        real_write = ui.write_progress
        def write(path, state):
            if state['stage'] == 'FAILED':
                raise denied()
            real_write(path, state)
        def run(*args, **kwargs):
            raise RuntimeError('PRIMARY_SIMULATION_FAILURE')
        error_log = io.StringIO()
        with patch.object(ui, 'validate_config', side_effect=lambda x: x), patch.object(ui, 'scenario_text', return_value='seed=43\n'), \
             patch.dict('sys.modules', {'run_mobility_multi': types.SimpleNamespace(main=run)}), \
             patch.object(ui, 'write_progress', side_effect=write), patch.dict(os.environ), contextlib.redirect_stderr(error_log):
            self.assertEqual(ui.main(args), 1)
        self.assertIn('PRIMARY_SIMULATION_FAILURE', error_log.getvalue())
        self.assertEqual(json.loads(self.path.read_text())['stage'], 'PREPARING')

    @unittest.skipUnless(os.name == 'nt', 'Requires native Windows file sharing')
    def test_native_windows_no_delete_share_recovers_after_reader_closes(self):
        import ctypes
        from ctypes import wintypes
        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                                      ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
        kernel.CreateFileW.restype = wintypes.HANDLE
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel.CloseHandle.restype = wintypes.BOOL
        handle = kernel.CreateFileW(str(self.path), 0x80000000, 0x1 | 0x2, None, 3, 0x80, None)
        self.assertNotEqual(handle, ctypes.c_void_p(-1).value)
        timer = threading.Timer(.15, lambda: kernel.CloseHandle(handle))
        timer.start()
        try:
            ui.write_progress(self.path, {'stage': 'RUNNING'})
        finally:
            timer.join()
        self.assertEqual(json.loads(self.path.read_text()), {'stage': 'RUNNING'})


if __name__ == '__main__':
    unittest.main()

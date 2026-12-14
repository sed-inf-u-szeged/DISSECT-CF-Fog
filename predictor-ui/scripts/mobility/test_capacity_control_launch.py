"""Launch-boundary checks, with real saved-trace reading; no research simulation."""
import json
import contextlib
import io
import os
from pathlib import Path
import shutil
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import capacity_control_launch as control
import run_mobility_batch as batch
import run_mobility_ui as ui
import test_mobility_ui


class CapacityLaunchTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.cfg = test_mobility_ui.UiConfigurationTest().config()

    def test_missing_and_false_flags_create_no_capacity_file(self):
        for config in ({}, {'capacityControl': False}):
            self.assertIsNone(control.ui_capacity_file(config, self.root))
        self.assertEqual(list(self.root.iterdir()), [])
        self.assertFalse(ui.validate_config(self.cfg)['capacityControl'])

    def test_boolean_opt_in_is_required(self):
        for value in ('true', 1, None, [], {}):
            with self.subTest(value=value), self.assertRaises(ValueError):
                ui.validate_config(dict(self.cfg, capacityControl=value))
        enabled = ui.validate_config(dict(self.cfg, capacityControl=True))
        self.assertTrue(enabled['capacityControl'])
        self.assertEqual(ui.scenario_text(enabled), ui.scenario_text(self.cfg))

    def test_explicit_preset_is_saved_without_overwriting_other_settings(self):
        f = control.ui_capacity_file({'capacityControl': True}, self.root)
        self.assertEqual(f.read_text(), control.UI_PRESET)
        self.assertEqual(control.ui_capacity_file({'capacityControl': True}, self.root), f)
        f.write_text('other settings')
        with self.assertRaisesRegex(ValueError, 'differ'):
            control.ui_capacity_file({'capacityControl': True}, self.root)
        self.assertEqual(f.read_text(), 'other settings')

    def test_settings_are_frozen_and_normalize_powershell_bom(self):
        p = self.root / 'settings.properties'
        p.write_bytes(b'\xef\xbb\xbf' + control.UI_PRESET.replace('\n', '\r\n').encode())
        frozen = control.read_capacity_settings(p)
        p.write_text('later edit')
        self.assertEqual(frozen, control.UI_PRESET.encode())
        self.assertIsNone(control.read_capacity_settings(None))
        for data in (b'', b'x' * 65537, b'\xff'):
            p.write_bytes(data)
            with self.assertRaises((ValueError, UnicodeError)):
                control.read_capacity_settings(p)

    def test_java_argument_is_single_path_and_native_command_is_unchanged(self):
        original = ['java', '-cp', 'runtime', 'Main', '--devices=3', 'nodes.xml', 'output']
        target = self.root / 'space ; settings.properties'
        command = control.controlled_command(original, target)
        self.assertEqual(command[:-1], original)
        self.assertEqual(command[-1], '--capacity-control=' + str(target.resolve()))
        self.assertEqual(control.controlled_command(original, None), original)
        self.assertEqual(len(original), 7)
        with self.assertRaises(ValueError):
            control.controlled_command(command, target)

    def test_ui_launch_forwards_enabled_flag_and_keeps_native_launch_clean(self):
        jar = self.root / batch.JAR
        jar.parent.mkdir(parents=True)
        jar.write_bytes(b'test dependency placeholder')
        (self.root / 'simulator/target/classes').mkdir()
        for enabled in (False, True):
            session = self.root / str(enabled)
            session.mkdir()
            cfg = session / 'config.json'
            cfg.write_text(json.dumps(dict(self.cfg, capacityControl=enabled)))
            captured = []
            def runner(args, **kwargs):
                captured.append((args, kwargs))
                return 0
            with patch.dict(sys.modules, {'run_mobility_multi': SimpleNamespace(main=runner)}), \
                    patch.object(ui.signal, 'signal'), patch.dict(os.environ):
                result = ui.main(['--config', str(cfg), '--session', str(session), '--project-root', str(self.root)])
            self.assertEqual(result, 0)
            args, kw = captured[0]
            self.assertEqual('--capacity-control' in args, enabled)
            if enabled:
                settings = Path(args[args.index('--capacity-control') + 1])
                self.assertEqual(settings.parent, session)
                self.assertEqual(settings.read_text(), control.UI_PRESET)
            self.assertEqual(kw['scenario_override'], ui.scenario_text(self.cfg))
            self.assertEqual(json.loads((session / 'effective-config.json').read_text())['capacityControl'], enabled)

    def make_sources(self):
        base = 'simulator/src/main/java/hu/u_szeged/inf/fog/simulator/'
        names = ['prediction/balance/' + n for n in ('CapacityControlConfig', 'CapacityTraceWriter',
                 'CapacityTraceJson', 'PredictiveCapacityController', 'CapacitySimulationLoop',
                 'CapacityBalancePolicy', 'NodeDemandEstimator', 'NodeStateReader', 'NodeStateSnapshot')]
        names += ['application/CapacityStartExecutor', 'application/CapacityLifecycleExecutor', 'prediction/ForecastSnapshot']
        for name in names:
            path = self.root / (base + name + '.java')
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('// current ' + name)
        return [base + n + '.java' for n in names]

    def test_multi_runner_reaches_java_with_saved_capacity_settings(self):
        import run_mobility_multi as multi
        import mobility_comparison_models
        import node_load_worker
        scripts = self.root / 'predictor-ui/scripts'
        for name in ('predictor_models', 'app_utils'):
            (scripts / name).mkdir(parents=True, exist_ok=True)
        for name in ('model_registry.py', 'error_metrics.py'):
            (scripts / name).write_text('# test fixture')
        ui_root = Path(__file__).resolve().parents[2] / 'ui'
        validators = self.root / 'predictor-ui/ui';validators.mkdir()
        for name in ('check-mobility-results.js', 'mobility-results.js', 'mobility-baseline-results.js',
                     'mobility-learning-results.js', 'mobility-multi-results.js', 'mobility-comparison-results.js',
                     'node-load-results.js', 'task-byte-results.js', 'capacity-control-results.js'):
            shutil.copyfile(ui_root / name, validators / name)
        settings = control.ui_capacity_file({'capacityControl': True}, self.root)
        for enabled in (False, True):
            captured = []
            def prepare(root, folder, java, **options):
                self.assertEqual(options['capacity_control'], enabled)
                (folder / 'runtime').mkdir()
                return 'test-classpath', self.root / 'nodes.xml'
            def execute(command, *args):
                captured.append(command)
                raise RuntimeError('Test stops at the process boundary; no JVM launched')
            with patch.object(multi.importlib.util, 'find_spec', return_value=object()), \
                    patch.object(mobility_comparison_models, 'preflight'), \
                    patch.object(node_load_worker, 'preflight'), \
                    patch.object(multi, 'prepare', side_effect=prepare), \
                    patch.object(multi, 'execute_monitored', side_effect=execute), \
                    contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                args = ['--project-root', str(self.root), '--devices', '3', '--minutes', '360']
                if enabled:
                    args += ['--capacity-control', str(settings)]
                self.assertEqual(multi.main(args, scenario_override=ui.scenario_text(self.cfg)), 1)
            self.assertEqual(len(captured), 1)
            parameters = [x for x in captured[0] if x.startswith('--capacity-control=')]
            self.assertEqual(len(parameters), int(enabled))
            if enabled:
                frozen = Path(parameters[0].split('=', 1)[1])
                self.assertNotEqual(frozen, settings)
                self.assertEqual(frozen.read_bytes(), settings.read_bytes())
                self.assertEqual(json.loads((frozen.parent / 'command.json').read_text()), captured[0])

    def test_runtime_recompiles_control_sources_from_the_current_snapshot(self):
        paths = self.make_sources()
        for rel in (batch.JAR, batch.XML, 'simulator/src/main/resources/demo/XML_examples/LPDS_32.xml',
                    'simulator/src/main/resources/demo/XML_examples/LPDS_16.xml', 'simulator/target/classes/existing.class'):
            path = self.root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'existing bytes')
        case = self.root / 'batch';case.mkdir()
        with patch.object(batch, 'SOURCES', []), patch.object(batch, 'execute', return_value=0) as execute:
            batch.prepare(self.root, case, 'java', capacity_control=True)
        command = execute.call_args.args[0]
        for rel in paths:
            frozen = case / 'runtime/source' / rel
            self.assertEqual(frozen.read_bytes(), (self.root / rel).read_bytes())
            self.assertIn(str(frozen), command)
        self.assertEqual((self.root / 'simulator/target/classes/existing.class').read_bytes(), b'existing bytes')

    def test_missing_control_source_fails_before_creating_runtime(self):
        paths = self.make_sources()
        (self.root / paths[0]).unlink()
        case = self.root / 'batch';case.mkdir()
        with self.assertRaisesRegex(ValueError, 'missing'):
            batch.prepare(self.root, case, 'java', capacity_control=True)
        self.assertFalse((case / 'runtime').exists())

    def make_record(self, name='complete'):
        fixtures = Path(os.environ['BALANCE_TRACE_CONTRACT_DIR'])
        output = self.root / 's08a-contract'
        shutil.copytree(fixtures / name, output)
        (output / 'multi-device.json').write_text(json.dumps(dict(run_id=output.name, status='COMPLETE',
            capacity_control=True, capacity_mode='predictive-capacity-v1',
            capacity_trace_schema_version=1, capacity_trace_file='capacity-control-trace.jsonl')))
        # Match the production binary writer on Windows and POSIX. Text-mode
        # write_text translates LF to CRLF on Windows and changes audited bytes.
        self.fixture_preset = control.UI_PRESET.replace('forecast_horizon_ms=180000', 'forecast_horizon_ms=60000')
        (output / 'capacity-control.properties').write_bytes(self.fixture_preset.encode('utf-8'))
        reader = Path(__file__).resolve().parents[2] / 'ui/capacity-control-results.js'
        return output, reader

    def test_real_reader_accepts_complete_recording_before_ui_handoff(self):
        output, reader = self.make_record()
        result = control.audit_capacity(output, self.fixture_preset.encode(), shutil.which('node'), reader)
        self.assertEqual(result['status'], 'COMPLETE')
        self.assertTrue(result['controlFinished'])

    def test_fixture_matches_launch_bytes_with_windows_text_newlines(self):
        original = Path.write_text
        def windows_text(path, data, *args, **kwargs):
            if kwargs.get('newline') is None:
                kwargs['newline'] = '\r\n'
            return original(path, data, *args, **kwargs)
        with patch.object(Path, 'write_text', windows_text):
            output, reader = self.make_record()
        self.assertEqual((output / 'capacity-control.properties').read_bytes(), self.fixture_preset.encode('utf-8'))
        self.assertTrue(control.audit_capacity(output, self.fixture_preset.encode('utf-8'), shutil.which('node'), reader)['controlFinished'])

    def test_audit_still_rejects_rewritten_executed_config_bytes(self):
        output, reader = self.make_record()
        changed = self.fixture_preset.replace('\n', '\r\n').encode('utf-8')
        (output / 'capacity-control.properties').write_bytes(changed)
        with self.assertRaisesRegex(ValueError, 'settings differ'):
            control.audit_capacity(output, self.fixture_preset.encode('utf-8'), shutil.which('node'), reader)

    def test_real_reader_rejects_missing_or_incomplete_recording(self):
        output, reader = self.make_record('incomplete')
        with self.assertRaisesRegex(ValueError, 'did not finish'):
            control.audit_capacity(output, self.fixture_preset.encode(), shutil.which('node'), reader)
        (output / 'capacity-control-trace.jsonl').unlink()
        with self.assertRaisesRegex(ValueError, 'validation failed'):
            control.audit_capacity(output, self.fixture_preset.encode(), shutil.which('node'), reader)

    def test_audit_rejects_changed_settings_and_silent_native_fallback(self):
        output, reader = self.make_record()
        with self.assertRaisesRegex(ValueError, 'settings differ'):
            control.audit_capacity(output, b'other settings', shutil.which('node'), reader)
        manifest = output / 'multi-device.json'
        data = json.loads(manifest.read_text());data['capacity_control'] = False;manifest.write_text(json.dumps(data))
        with self.assertRaisesRegex(ValueError, 'mode differs'):
            control.audit_capacity(output, self.fixture_preset.encode(), shutil.which('node'), reader)

    def test_native_audit_does_not_require_a_control_trace(self):
        output = self.root / 'native';output.mkdir()
        (output / 'multi-device.json').write_text('{}')
        result = control.audit_capacity(output, None, None, None)
        self.assertEqual(result['mode'], 'native')


if __name__ == '__main__':
    unittest.main()

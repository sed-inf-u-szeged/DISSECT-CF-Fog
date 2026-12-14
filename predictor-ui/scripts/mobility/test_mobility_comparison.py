"""Real model persistence and causal-boundary checks (not accuracy benchmarks)."""
from dataclasses import replace
from pathlib import Path
import tempfile
import unittest
import numpy as np
from build_mobility_windows import write_json
from mobility_comparison_models import Candidate, METHODS, imm_predict, validate_methods
from mobility_online_buffer import OnlineSampleBuffer
from mobility_online_lstm import tensorflow_runtime, training_data
from test_mobility_online_buffer import samples, feed
import test_mobility_ui
from run_mobility_ui import validate_config
from audit_mobility_comparison import verify_replayed_positions
from mobility_learning import displacement_to_gps
from mobility_online_buffer import REFERENCE


class ComparisonModelTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tf = tensorflow_runtime()

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        buffer = OnlineSampleBuffer()
        events = feed(buffer, samples(41), final=False)
        self.request = events[-1][3]
        self.snapshot = self.root / 'request.json'
        write_json(self.snapshot, dict(self.request.metadata(), windows=[w.record() for w in self.request.windows]))

    def test_model_selection_is_optional_and_strict(self):
        cfg = test_mobility_ui.UiConfigurationTest().config()
        self.assertEqual(validate_config(cfg)['models'], [])
        self.assertEqual(validate_methods(['TCN', 'IMM/Kalman']), ['IMM/Kalman', 'TCN'])
        for invalid in ['TCN', None, ['UnknownModel'], ['TCN', 'TCN'], [True]]:
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                validate_config(dict(cfg, models=invalid))

    def test_imm_has_sensible_stationary_and_constant_velocity_predictions(self):
        x = np.zeros((2, 8, 6))
        x[1, :, 0] = np.arange(-7, 1) * 120
        x[1, :, 1] = np.arange(-7, 1) * -60
        predicted = imm_predict(x)
        np.testing.assert_allclose(predicted[0], [0, 0], atol=1e-8)
        np.testing.assert_allclose(predicted[1], [120, -60], atol=1)
        np.testing.assert_array_equal(x[1, -1], np.zeros(6))

    def test_real_training_reload_batch_invariance_and_artifact_integrity(self):
        x = training_data(self.request)['x']
        for method in METHODS:
            with self.subTest(method=method):
                directory = self.root / method.replace('/', '-')
                candidate = Candidate.fit(method, self.tf, self.request, self.snapshot, directory)
                replay = Candidate.load(self.tf, directory)
                predictions = candidate.predict(x)
                np.testing.assert_allclose(predictions, replay.predict(x), rtol=1e-5, atol=1e-5)
                np.testing.assert_allclose(predictions[:1], replay.predict(x[:1]), rtol=1e-5, atol=1e-5)
                self.assertEqual(candidate.metadata['fit_windows'], 0 if method == 'IMM/Kalman' else 32)
                artifact = directory / next(iter(candidate.metadata['artifacts']))
                with artifact.open('ab') as stream:
                    stream.write(b'changed')
                with self.assertRaisesRegex(ValueError, 'artifact changed'):
                    Candidate.load(self.tf, directory)

    def test_future_targets_and_changed_snapshot_are_rejected_before_fit(self):
        for method in METHODS:
            with self.assertRaisesRegex(ValueError, 'Unavailable training label'):
                Candidate.fit(method, self.tf, replace(self.request, requested_at_sim_ms=self.request.requested_at_sim_ms-1),
                              self.snapshot, self.root / 'bad')
        changed = dict(self.request.metadata(), windows=[w.record() for w in self.request.windows])
        changed['windows'][0]['y'] = [999, 999]
        write_json(self.snapshot, changed)
        with self.assertRaisesRegex(ValueError, 'snapshot differs'):
            Candidate.fit('XGBoost', self.tf, self.request, self.snapshot, self.root / 'bad')
        self.assertFalse((self.root / 'bad').exists())

    def test_replay_retries_online_batch_shape_without_relaxing_position_tolerance(self):
        class BatchSensitiveModel:
            def predict(self, x):
                # Emulate accumulated float32 differences in a batched kernel.
                return np.tile([5 if len(x) > 1 else 0, 0], (len(x), 1))
        windows = [dict(x=np.zeros((8, 6)), anchor_latitude_deg=47.68,
                        anchor_longitude_deg=16.65) for _ in range(2)]
        logged = displacement_to_gps(np.zeros((2, 2)), [[47.68, 16.65]] * 2, REFERENCE)
        verify_replayed_positions(BatchSensitiveModel(), windows, logged)
        changed = logged.copy(); changed[0, 0] += .001
        with self.assertRaisesRegex(ValueError, 'online batch size'):
            verify_replayed_positions(BatchSensitiveModel(), windows, changed)


if __name__ == '__main__':
    unittest.main()

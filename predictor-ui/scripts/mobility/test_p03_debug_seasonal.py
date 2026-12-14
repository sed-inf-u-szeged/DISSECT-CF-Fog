"""P03 causal baseline and workflow configuration regression checks."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from node_load_baselines import predict_baseline
from node_load_worker import Worker, validate_options
from run_mobility_ui import validate_config, scenario_text


class DebugSeasonalTest(unittest.TestCase):
    def test_repeats_past_cycle_at_unaligned_origins(self):
        for origin in (191, 286, 414):
            history = [float(i * 7 % 193) for i in range(origin - 191, origin + 1)]
            result = predict_baseline('SeasonalNaive32', history, origin)
            self.assertEqual(result['values'], history[-32:] * 2)
            self.assertEqual(result['status']['first_used_index'], origin - 31)
            self.assertEqual(result['status']['last_used_index'], origin)
            self.assertEqual(history[-1], result['values'][31])

    def test_rejects_bad_history_or_premature_origin(self):
        for data, origin in [([100] * 191, 191), ([100] * 193, 192),
                             ([100] * 191 + [float('nan')], 191),
                             ([100] * 191 + [-1], 191), ([100] * 192, 190)]:
            with self.subTest(origin=origin), self.assertRaises(ValueError):
                predict_baseline('SeasonalNaive32', data, origin)

    def test_comparator_never_starts_neural_runtime(self):
        with tempfile.TemporaryDirectory() as tmp:
            worker = Worker(Path(tmp), 1)
            with patch.object(worker, 'runtime', side_effect=AssertionError('TensorFlow called')):
                result = worker.handle(dict(op='BASELINE', model='SeasonalNaive32', node='west',
                    version='online-v1', origin_index=191, values=list(range(192))))
            self.assertEqual(result['values'], list(range(160,192))*2)
            self.assertFalse(worker.models)

    def test_debug_is_separate_from_legacy_observe_and_accepts_cross_city_peaks(self):
        for profile in ('debug','observe','candidate'):
            self.assertEqual(validate_options(['LSTM'], profile, 1), ['LSTM'])
        cfg = validate_config(dict(strategy='nomadic', devices=15, minutes=480,
            drainMinutes=1440, seed=42, latitude=47.73, longitude=18.27, speed=4.1,
            waypoints=[[0,0],[1600,0],[1600,600],[0,0]], repeatRoute=True,
            infrastructure='hungary-cities', cityPlacement='distributed', cityCoverageKm=30,
            cityTrip='sopron-szombathely-return', cityTripSpeed=15, deviceWorkload='periodic-burst',
            brokerPolicy='cv-prewarm', workers=4, workerThreads=1, loadProfile='debug',
            loadModels=['LSTM','TCN','GRU','PatchTST'], models=[]))
        text = scenario_text(cfg)
        self.assertIn('city_trip=sopron-szombathely-return\n', text)
        self.assertIn('device_workload=periodic-burst\n', text)
        self.assertEqual(cfg['loadProfile'], 'debug')


if __name__ == '__main__':
    unittest.main()

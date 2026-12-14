"""A faster run is invalid if it changes physical outcomes or lifecycle choices."""
import unittest
from compare_mobility_workers import normalized, same


class ComparisonContractTest(unittest.TestCase):
    def test_only_execution_metadata_is_normalized(self):
        a = {'run_id': 'trial-a', 'predictor_name': 'mobility:7:trial-a:1:0:position:LSTM',
             'snapshot_sha256': 'a', 'predict_wall_ms': 10, 'decision': 'REJECT', 'target_ms': 60000}
        b = dict(a, run_id='trial-b', predictor_name='mobility:7:trial-b:1:0:position:LSTM',
                 snapshot_sha256='b', predict_wall_ms=3)
        self.assertEqual(normalized(a, 'trial-a'), normalized(b, 'trial-b'))
        b['decision'] = 'PASS'
        self.assertFalse(same(normalized(a, 'trial-a'), normalized(b, 'trial-b'), True))

    def test_numeric_tolerance_never_relaxes_target_time_or_category(self):
        self.assertTrue(same({'error_m': 100.0}, {'error_m': 100.0000001}, True))
        self.assertFalse(same({'target_ms': 60000}, {'target_ms': 60001}, True))
        self.assertFalse(same({'target_ms': '60000'}, {'target_ms': '60001'}, True))
        self.assertFalse(same({'position_error_m': '100.0'}, {'position_error_m': '101.0'}, True))
        self.assertFalse(same({'connected': 11}, {'connected': 12}))


if __name__ == '__main__':
    unittest.main()

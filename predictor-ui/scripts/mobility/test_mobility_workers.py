"""Partitions must preserve device histories and reject foreign work."""
import io
import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

import test_mobility_multi as fixtures
from mobility_multi_worker import serve_multi
from run_mobility_ui import validate_config
import test_mobility_ui as ui_fixtures


class WorkerPartitionTest(unittest.TestCase):
    def setUp(self):
        self.fixture = fixtures.MultiDeviceTest()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)

    def test_shards_preserve_all_protocol_responses_and_training_snapshots(self):
        f = self.fixture
        transactions = f.input(count=4, special=True)
        _, sequential = f.run_input(transactions, count=4)
        def responses(value):
            return sorted(line for line in value.splitlines() if line.startswith('DEVICE\t'))
        for workers in (2, 4):
            with TemporaryDirectory() as temp:
                output = Path(temp)
                replies = []
                for index in range(workers):
                    stream = [s for s in transactions if int(s.splitlines()[0].split('\t')[1]) % workers == index]
                    reply = io.StringIO()
                    result = serve_multi(f.policy, output, 'multi-test', 4, 121, f.trainer,
                                         io.StringIO(''.join(stream) + 'END\n'), reply,
                                         workers=workers, worker_index=index)
                    self.assertEqual(result['owned_device_ids'], [str(i) for i in range(index, 4, workers)])
                    replies.extend(responses(reply.getvalue()))
                self.assertEqual(sorted(replies), responses(sequential))
                for original in (f.output / 'devices').rglob('scheduled-request-*.json'):
                    self.assertEqual(json.loads(original.read_text()),
                                     json.loads((output / original.relative_to(f.output)).read_text()))

    def test_foreign_device_cannot_enter_partition(self):
        f = self.fixture
        stream = next(s for s in f.input(count=4) if s.startswith('DEVICE\t1\n'))
        with self.assertRaisesRegex(ValueError, 'Unknown device frame'):
            serve_multi(f.policy, f.output, 'multi-test', 4, 121, f.trainer,
                        io.StringIO(stream), io.StringIO(), workers=2, worker_index=0)
        state = json.loads((f.output / 'workers/0/multi-worker.json').read_text())
        self.assertEqual(state['status'], 'FAILED')
        self.assertFalse((f.output / 'devices/1').exists())

    def test_ui_worker_settings_and_old_config_compatibility(self):
        cfg = ui_fixtures.UiConfigurationTest().config()
        self.assertEqual(validate_config(cfg)['workers'], 1)
        for count in (1, 2, 4):
            self.assertEqual(validate_config(dict(cfg, workers=count))['workers'], count)
        for fields in ({'workers': 0}, {'workers': 3}, {'workers': True}, {'workers': 2.5},
                       {'workers': 4, 'devices': 2}, {'workerThreads': 0},
                       {'workerThreads': True}, {'workerThreads': 9}):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                validate_config(dict(cfg, **fields))


if __name__ == '__main__':
    unittest.main()

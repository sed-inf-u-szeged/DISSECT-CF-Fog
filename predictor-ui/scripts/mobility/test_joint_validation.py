"""Synthetic recorded-stream fixtures test acceptance logic, not simulator performance."""
import csv
import json
from pathlib import Path
import tempfile
import unittest

from audit_joint_handover import A, B, TRIP, compare, inspect_run, verify_evidence, write_tables
from run_joint_validation import configs_for, previous_stage, write_review
from run_mobility_ui import scenario_text


def write_json(path, data):
    path.write_text(json.dumps(data), encoding='utf-8')


def write_csv(path, fields, data):
    with path.open('w', newline='', encoding='utf-8') as stream:
        writer = csv.DictWriter(stream, fieldnames=fields)
        writer.writeheader(); writer.writerows(data)


class JointValidationTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(); self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.project = Path(__file__).resolve().parents[3]
        self.cfgs = dict(configs_for(self.project, 'handover', 42))
        self.control = self.make_run('control', False)
        self.trip = self.make_run('travelling', True)

    def make_run(self, name, travel):
        root = self.root / name; root.mkdir()
        nodes = [A, B, 'Gyor_fog1', 'Szeged_fog2', 'Pecs_fog2', 'Kecskemet_fog1', 'Miskolc_fog2', 'Debrecen_fog2', 'Gyongyos_fog1']
        entries = []
        for device in range(15):
            node = nodes[device % 9]
            child = root / 'devices' / str(device); child.mkdir(parents=True)
            moving = travel and node == A
            entries.append(dict(device_id=str(device), path='devices/' + str(device), start_node=node,
                                movement_profile=TRIP if moving else 'local'))
            samples = []
            for i in range(121):
                here = B if moving and 34 <= i < 96 else node
                samples.append(dict(run_id=name, device_id=str(device), time_ms=(i + 3) * 60000, current_node=here))
            write_csv(child / 'mobility_samples.csv', ['run_id', 'device_id', 'time_ms', 'current_node'], samples)
        write_json(root / 'multi-device.json', dict(status='COMPLETE', accounting_check='passed', connection_control=False,
                   run_id=name, device_count=15, devices=entries, duration_ms=7200000,
                   expected_observations_per_device=121, generated_bytes=180000, upload_completed_bytes=180000))
        write_json(root / 'audit.json', dict(status='COMPLETE', accounting='PASSED', saved_model_replay='PASSED', feature_isolation='PASSED'))
        write_json(root / 'node_topology.json', dict(run_id=name, nodes=nodes, range=30000))
        (root / 'scenario-effective.properties').write_text(scenario_text(self.cfgs[name]), encoding='utf-8')
        (root / 'device_demand_schedule.csv').write_text('device_id,measurement_index,measurement_started_ms,bytes\n0,0,0,100\n', encoding='utf-8')
        (root / 'run.properties').write_text('accounting_check=passed\n', encoding='utf-8')
        data = []
        for minute in range(124):
            for node in (A, B):
                rate = (0 if node == A else 400) if travel else 200
                count = (0 if node == A else 4) if travel else 2
                data.append(dict(node_id=node, time_ms=minute * 60000,
                                 device_upload_completed_bytes_derived=minute * rate,
                                 waiting_assignment_bytes=0, connected_devices=count))
        write_csv(root / 'node_load_samples.csv', list(data[0]), data)
        return root

    def test_accepts_real_counter_transfer_even_when_queues_are_zero(self):
        report = compare(self.control, self.trip)
        self.assertEqual(report['status'], 'PASSED')
        self.assertEqual(report['traveller_ids'], ['0', '9'])
        self.assertEqual(len(report['travelling']['events']), 4)
        self.assertEqual(report['travelling_nodes'][B]['upload_arrivals_bytes'], 4000)
        self.assertEqual(report['travelling_nodes'][B]['peak_waiting_bytes'], 0)
        write_tables(report, self.root)
        self.assertIn('Sopron_fog2', (self.root / 'handover-events.csv').read_text(encoding='utf-8-sig'))

    def test_rejects_a_route_that_never_switches_connection(self):
        file = self.trip / 'devices/0/mobility_samples.csv'
        file.write_text(file.read_text().replace(B, A))
        with self.assertRaisesRegex(ValueError, 'two intended cities'):
            compare(self.control, self.trip)

    def test_rejects_disconnection_and_a_missing_return(self):
        file = self.trip / 'devices/0/mobility_samples.csv'
        original = file.read_text()
        file.write_text(original.replace(',Szombathely_fog2', ',NONE', 1))
        with self.assertRaisesRegex(ValueError, 'disconnection'):
            compare(self.control, self.trip)
        # Replace all observations after arrival by B: outward-only is insufficient.
        lines = original.splitlines()
        for i in range(35, len(lines)):
            lines[i] = lines[i].replace(A, B)
        file.write_text('\n'.join(lines) + '\n')
        with self.assertRaisesRegex(ValueError, 'return handovers'):
            compare(self.control, self.trip)

    def test_rejects_changed_workload_or_topology(self):
        file = self.trip / 'device_demand_schedule.csv'; original = file.read_text()
        file.write_text(original.replace('100', '200'))
        with self.assertRaisesRegex(ValueError, 'demand traces'):
            compare(self.control, self.trip)
        file.write_text(original)
        write_json(self.trip / 'node_topology.json', dict(nodes=[], range=20000))
        with self.assertRaisesRegex(ValueError, 'topology differs'):
            compare(self.control, self.trip)

    def test_rejects_connections_without_transfer_of_uploaded_bytes(self):
        path = self.trip / 'node_load_samples.csv'
        with path.open() as stream:
            data = list(csv.DictReader(stream))
        for row in data:
            row['device_upload_completed_bytes_derived'] = int(row['time_ms']) // 60000 * 200
        write_csv(path, list(data[0]), data)
        with self.assertRaisesRegex(ValueError, 'upload-arrival transfer'):
            compare(self.control, self.trip)

    def test_rejects_missing_audit_and_unsafe_device_paths(self):
        write_json(self.trip / 'audit.json', dict(status='COMPLETE'))
        with self.assertRaisesRegex(ValueError, 'audit must pass'):
            inspect_run(self.trip)
        manifest = json.loads((self.control / 'multi-device.json').read_text())
        manifest['devices'][0]['path'] = '../other'
        write_json(self.control / 'multi-device.json', manifest)
        with self.assertRaisesRegex(ValueError, 'path or order'):
            inspect_run(self.control)

    def test_rejects_missing_minute_and_detects_changed_saved_evidence(self):
        inspection = inspect_run(self.trip)
        verify_evidence(inspection)
        path = self.trip / 'node_load_samples.csv'
        lines = path.read_text().splitlines()
        path.write_text('\n'.join(line for line in lines if not line.startswith(A + ',3000000,')) + '\n')
        with self.assertRaisesRegex(ValueError, 'Missing node samples'):
            compare(self.control, self.trip)
        with self.assertRaisesRegex(ValueError, 'evidence is missing or changed'):
            verify_evidence(inspection)

    def test_larger_stages_require_completed_unchanged_evidence(self):
        hashes = {'source.py': 'test-source-hash'}
        with self.assertRaises(ValueError):
            previous_stage(None, 'scale100', hashes)
        report = dict(schema_version=1, stage='handover', status='COMPLETE', source_sha256=hashes,
                      handover=compare(self.control, self.trip))
        path = self.root / 'report.json'; write_json(path, report)
        self.assertEqual(previous_stage(path, 'scale100', hashes)['stage'], 'handover')
        with self.assertRaisesRegex(ValueError, 'Source changed'):
            previous_stage(path, 'scale100', {'source.py': 'edited'})
        with self.assertRaisesRegex(ValueError, 'scale100 stage'):
            previous_stage(path, 'full100', hashes)
        report['status'] = 'FAILED'; write_json(path, report)
        with self.assertRaises(ValueError):
            previous_stage(path, 'scale100', hashes)

    def test_configuration_stages_do_not_silently_enable_expensive_models(self):
        short = dict(configs_for(self.project, 'scale100', 43))['scale100']
        full = dict(configs_for(self.project, 'full100', 43))['full100']
        self.assertEqual((short['devices'], short['minutes'], short['loadModels'], short['models'], short['seed']), (100, 120, [], [], 43))
        self.assertEqual((full['devices'], full['minutes'], full['loadModels']), (100, 480, ['LSTM', 'TCN', 'GRU', 'PatchTST']))
        self.assertEqual(short['cityTrip'], 'local')
        with self.assertRaises(ValueError):
            configs_for(self.project, 'handover', -1)

    def test_failed_review_remains_failed_and_does_not_need_model_artifacts(self):
        report = dict(stage='handover', status='FAILED', error='test failure', cases=[
            dict(label='control', status='FAILED', session=str(self.control))])
        write_review(self.root, report)
        self.assertIn('Status: FAILED', (self.root / 'review.md').read_text())
        self.assertTrue((self.root / 'review.zip').is_file())


if __name__ == '__main__':
    unittest.main()

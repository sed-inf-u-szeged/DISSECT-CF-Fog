import csv
import json
from pathlib import Path
import tempfile
import unittest
from audit_device_demand import audit, demand_bytes
from run_mobility_ui import validate_config, scenario_text
from review_load_experiment import score, load_blocks


class DemandTests(unittest.TestCase):
    def test_backwards_compatibility_and_bounds(self):
        for d in range(15):
            for i in range(480):
                self.assertEqual(demand_bytes('constant',d,i,42),100)
                base=demand_bytes('periodic-burst',d,i,42)
                self.assertEqual(base,demand_bytes('periodic-burst',d,i+32,999))
                value=demand_bytes('periodic-noisy',d,i,42)
                self.assertTrue(.8*base <= value <= 1.2*base)

    def test_seed_device_and_measurement_streams_are_independent_and_nonperiodic(self):
        a=[demand_bytes('periodic-noisy',0,i,42) for i in range(128)]
        b=[demand_bytes('periodic-noisy',0,i,43) for i in range(128)]
        c=[demand_bytes('periodic-noisy',32,i,42) for i in range(128)]
        self.assertNotEqual(a,b);self.assertNotEqual(a,c);self.assertNotEqual(a[:32],a[32:64])
        self.assertEqual(a,list(reversed([demand_bytes('periodic-noisy',0,i,42) for i in reversed(range(128))])))

    def test_ui_boundary_passes_noise_and_seed_without_changing_route(self):
        cfg=dict(strategy='nomadic',devices=15,minutes=480,drainMinutes=1440,seed=42,
                 latitude=47.73,longitude=18.27,infrastructure='hungary-cities',cityPlacement='distributed',
                 cityCoverageKm=30,cityTrip='sopron-szombathely-return',cityTripSpeed=15,speed=4.1,
                 waypoints=[[0,0],[1600,0],[1600,600],[0,0]],repeatRoute=True,workers=4,workerThreads=1,
                 loadModels=['LSTM','TCN','GRU','PatchTST'],loadProfile='debug',models=[],
                 brokerPolicy='cv-prewarm',deviceWorkload='periodic-noisy')
        actual=validate_config(cfg);text=scenario_text(actual)
        self.assertIn('device_workload=periodic-noisy\n',text);self.assertIn('seed=42\n',text)
        self.assertIn('city_trip=sopron-szombathely-return\n',text)
        self.assertEqual(actual['loadProfile'],'debug')

    def fixture(self,p):
        seed=42;size=demand_bytes('periodic-noisy',0,0,seed)
        (p/'scenario-effective.properties').write_text('seed=42\ndevice_workload=periodic-noisy\n')
        (p/'run.properties').write_text('seed=42\ndevice_workload=periodic-noisy\n'
            'device_workload_noise_algorithm=sha256-counter-percent-v1\ndevice_workload_noise_percent=20\n'
            'device_workload_noise_seed=42\ndevice_workload_random_stream=INDEPENDENT_SEED_DEVICE_MEASUREMENT\n'
            f'generated_bytes={size}\nassigned_bytes_final={size}\n')
        (p/'multi-device.json').write_text(json.dumps(dict(device_count=1,generated_bytes=size,upload_completed_bytes=size)))
        (p/'device_demand_schedule.csv').write_text('device_id,measurement_index,measurement_started_ms,bytes\n'+f'0,0,193000,{size}\n')
        return size

    def test_audit_rejects_payload_corruption_missing_rows_and_counter_mismatch(self):
        with tempfile.TemporaryDirectory() as t:
            p=Path(t);size=self.fixture(p);self.assertEqual(audit(p)['status'],'PASSED')
            f=p/'device_demand_schedule.csv';f.write_text(f.read_text().replace(str(size)+'\n',str(size+1)+'\n'))
            with self.assertRaisesRegex(ValueError,'Demand mismatch'):audit(p)
            self.fixture(p);f.write_text(f.read_text().splitlines()[0]+'\n')
            with self.assertRaisesRegex(ValueError,'every device'):audit(p)
            self.fixture(p);m=p/'multi-device.json';data=json.loads(m.read_text());data['generated_bytes']+=1;m.write_text(json.dumps(data))
            with self.assertRaisesRegex(ValueError,'Scheduled demand'):audit(p)

    def test_percentage_and_mae_describe_different_errors(self):
        result=score([(0,0),(50,100),(100,100),(220,200)])
        self.assertEqual(result['matched'],4);self.assertEqual(result['mae_bytes'],17.5)
        self.assertEqual(result['within_tolerance_percent'],75)

    def test_report_excludes_incomplete_final_window(self):
        with tempfile.TemporaryDirectory() as t:
            p=Path(t);run=p.name
            (p/'node_load_model_summary.json').write_text(json.dumps(dict(models=[],profile='debug',
                quality_policy=dict(relative_tolerance=.2,absolute_tolerance_bytes=.1))))
            (p/'node_load_baseline_summary.json').write_text(json.dumps(dict(models=['LR'])))
            sh='run_id,node_id,sample_index,time_ms,waiting_assignment_bytes,running_tasks,connected_devices\n'
            (p/'node_load_samples.csv').write_text(sh+''.join(f'{run},fog,{i},{i*60000},100,0,1\n' for i in range(72)))
            ph='run_id,node_id,model,version,origin_index,target_index,predicted_bytes\n'
            eh=ph.rstrip('\n')+',actual_bytes\n'
            forecasts=[];evaluations=[]
            for origin in (0,64):
                for target in range(origin+1,origin+65):
                    row=f'{run},fog,LR,online-v1,{origin},{target},100'
                    forecasts.append(row+'\n')
                    if target<72:evaluations.append(row+',100\n')
            (p/'node_load_baseline_predictions.csv').write_text(ph+''.join(forecasts))
            (p/'node_load_baseline_evaluations.csv').write_text(eh+''.join(evaluations))
            (p/'node_load_model_predictions.csv').write_text(ph);(p/'node_load_model_evaluations.csv').write_text(eh)
            result=load_blocks(p)
            self.assertEqual(len(result['complete_shared_blocks']),1)
            self.assertEqual(result['complete_shared_blocks'][0]['issue_min'],0)
            self.assertEqual(result['incomplete_blocks'][0]['observed_targets'],7)


if __name__=='__main__': unittest.main()

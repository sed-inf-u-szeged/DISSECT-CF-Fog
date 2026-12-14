"""Result-integrity regression tests. BROKER_AUDIT_FIXTURE points to an audited native run."""
import csv
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from audit_broker_warmup import audit

@unittest.skipUnless(os.environ.get('BROKER_AUDIT_FIXTURE'),'An actual completed mobility run is required')
class BrokerAuditIntegrityTest(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name); source=Path(os.environ['BROKER_AUDIT_FIXTURE'])
        for name in ('multi-device.json','scenario-effective.properties','broker_orchestration_summary.json',
                     'broker_orchestration_events.jsonl','node_topology.json','device_demand_schedule.csv','device_upload_latency.csv'):
            shutil.copy2(source/name,self.root/name)
        for p in source.glob('devices/*/position_baseline_predictions.csv'):
            dest=self.root/p.relative_to(source);dest.parent.mkdir(parents=True,exist_ok=True);shutil.copy2(p,dest)

    def test_unmodified_native_result_passes(self):
        self.assertEqual(audit(self.root)['status'],'PASSED')

    def test_forecast_changed_after_the_fact_is_rejected(self):
        p=self.root/'broker_orchestration_events.jsonl'; events=[json.loads(x) for x in p.read_text().splitlines()]
        next(x for x in events if x['event']=='DECISION')['predicted_latitude_deg']+=.01
        p.write_text(''.join(json.dumps(x)+'\n' for x in events))
        with self.assertRaisesRegex(ValueError,'differs from published forecast'): audit(self.root)

    def test_wrong_expiry_timestamp_is_rejected(self):
        p=self.root/'broker_orchestration_events.jsonl'; events=[json.loads(x) for x in p.read_text().splitlines()]
        next(x for x in events if x['event']=='LEASE_RELEASED')['reason']='EXPIRED'
        p.write_text(''.join(json.dumps(x)+'\n' for x in events))
        with self.assertRaisesRegex(ValueError,'Expiry'): audit(self.root)

    def test_duplicate_upload_is_rejected(self):
        p=self.root/'device_upload_latency.csv'; lines=p.read_text().splitlines(True);p.write_text(''.join(lines+[lines[1]]))
        with self.assertRaisesRegex(ValueError,'duplicate upload'): audit(self.root)

    def test_broker_energy_window_runtime_must_match_events(self):
        p=self.root/'broker_orchestration_summary.json'; s=json.loads(p.read_text());s['nodes'][0]['broker_running_ms_in_energy_window']+=1000;p.write_text(json.dumps(s))
        with self.assertRaisesRegex(ValueError,'on-time'): audit(self.root)

if __name__=='__main__': unittest.main()

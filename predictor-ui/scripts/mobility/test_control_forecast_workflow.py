"""Independent Python replay of freshly generated Java control decisions."""
import json,os,tempfile,unittest
from pathlib import Path
from audit_control_models import replay,forecast

STEP=60000

class ControlForecastWorkflowAuditTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.contract=Path(os.environ['S14_CONTROL_CONTRACT_DIR'])

    def mobility_sources(self,now):
        i=now//STEP
        return [forecast('HoldPosition','v1',now,now,now+STEP,[47+i*.001,16]),
                forecast('TCN','v1',now,now,now+STEP,[-31 if i==80 else 47+(i+1)*.001,16])]

    def check_position(self,path):
        return replay(path,'run','0','POSITION','TCN','candidate',
                      {i*STEP:[47+i*.001,16] for i in range(100)},self.mobility_sources,True,
                      'capacity-input-v2',3*STEP,15)

    def test_java_mobility_maturity_extension_guard_and_final_censoring(self):
        selected=self.check_position(self.contract/'position.jsonl')
        self.assertEqual(selected[65*STEP][0]['model'],'HoldPosition')
        self.assertEqual(selected[66*STEP][0]['model'],'TCN')
        self.assertEqual(selected[80*STEP][0]['model'],'HoldPosition')
        self.assertIsNone(selected[99*STEP][0])

    def test_java_load_vector_gaps_use_only_common_observed_targets(self):
        def candidates(now):
            if now//STEP%64>=62:return []
            return [forecast(m,'v1',now,now,now+3*STEP,[v]) for m,v in [('LR',80),('TCN',100)]]
        selected=replay(self.contract/'queue.jsonl','run','node','QUEUED_BYTES','TCN','candidate',
                        {i*STEP:[100] for i in range(140)},candidates,False,'capacity-input-v2',3*STEP)
        self.assertEqual(selected[70*STEP][0]['model'],'TCN')
        self.assertEqual(selected[130*STEP][0]['model'],'TCN')

    def test_changed_source_rejection_and_future_score_target_fail_audit(self):
        source=[json.loads(line) for line in (self.contract/'position.jsonl').read_text().splitlines()]
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'modified.jsonl'
            for kind in ('source','rejection','target'):
                rows=json.loads(json.dumps(source))
                if kind=='source':rows[80]['source_candidates'][1]['value']=[47,16]
                if kind=='rejection':rows[80]['rejected']=[]
                if kind=='target':rows[70]['common_targets_ms'][-1]+=STEP
                path.write_text(''.join(json.dumps(r)+'\n' for r in rows))
                with self.assertRaises(ValueError):self.check_position(path)

if __name__=='__main__':unittest.main(verbosity=2)

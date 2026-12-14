import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from control_model_config import validate_selection
from run_mobility_ui import validate_config
from test_mobility_ui import UiConfigurationTest
from audit_control_models import replay, forecast

class ControlConfigTest(unittest.TestCase):
    def test_absent_settings_preserve_legacy_runs(self):
        c=validate_config(UiConfigurationTest().config())
        self.assertEqual((c['controlMobilityModel'],c['controlLoadModel']),('legacy','legacy'))
    def test_preferences_are_independent_and_require_enabled_families(self):
        for m in ['LSTM','TCN','GRU','PatchTST']:
            self.assertEqual(validate_selection(m,'LR',[m] if m!='LSTM' else [],[],True),(m,'LR'))
            self.assertEqual(validate_selection('ConstantVelocity',m,[],[m],True),('ConstantVelocity',m))
        for args in [('GRU','auto',[],[],True),('auto','TCN',[],[],True),('XGBoost','auto',['XGBoost'],[],True),('auto','auto',[],[],False)]:
            with self.assertRaises(ValueError):validate_selection(*args)
    def test_ui_boundary_rejects_unknown_or_disabled_preferences(self):
        cfg=UiConfigurationTest().config(capacityControl=True,models=['GRU'],loadModels=['PatchTST'],controlMobilityModel='GRU',controlLoadModel='PatchTST')
        self.assertEqual(validate_config(cfg)['controlMobilityModel'],'GRU')
        for changes in [dict(models=[]),dict(loadModels=[]),dict(controlLoadModel='TCN'),dict(capacityControl=False)]:
            with self.assertRaises(ValueError):validate_config(dict(cfg,**changes))

class ControlAuditTest(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup);self.path=Path(self.tmp.name)/'selection.jsonl'
        self.p=forecast('LR','v1',0,0,60000,[100])
        self.row=dict(schema_version=1,policy='capacity-input-v1',run_id='run',subject_id='node',kind='QUEUED_BYTES',sequence=1,at_ms=0,preferred='auto',actual=[100],allow_forecast=True,minimum_hits_percent=80,relative_tolerance=.2,candidates=[self.p],scores=[],reason='BASELINE_WARMUP',selected=self.p)
    def check(self):
        self.path.write_text(json.dumps(self.row)+'\n')
        return replay(self.path,'run','node','QUEUED_BYTES','auto','candidate',{0:[100]},lambda t:[self.p],False)
    def test_independent_replay_accepts_observed_baseline_selection(self):
        self.assertEqual(self.check()[0][0]['model'],'LR')
    def test_forged_choice_qualification_actual_and_missing_rows_are_rejected(self):
        original=self.row.copy()
        for field,value in [('selected',forecast('TCN','v1',0,0,60000,[100])),('actual',[0]),('scores',[{'model':'LR'}]),('sequence',2),('reason','PREFERRED_QUALIFIED')]:
            self.row=dict(original,**{field:value})
            with self.assertRaises((ValueError,KeyError)):self.check()
        self.path.write_text('')
        with self.assertRaises(ValueError):replay(self.path,'run','node','QUEUED_BYTES','auto','candidate',{0:[100]},lambda t:[self.p],False)

if __name__=='__main__':unittest.main()

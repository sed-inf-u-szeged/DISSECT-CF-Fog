import unittest
from pathlib import Path
import json
from run_mobility_ui import validate_config, scenario_text

class BrokerPolicyConfigTest(unittest.TestCase):
    def setUp(self):
        self.config=json.loads((Path(__file__).resolve().parents[2]/'configs/mobility/w07f-handover-return.json').read_text())

    def test_old_config_keeps_reactive_policy(self):
        self.assertEqual(validate_config(self.config)['brokerPolicy'],'reactive')

    def test_explicit_prewarm_is_exported_to_java(self):
        self.config['brokerPolicy']='cv-prewarm'
        self.assertIn('broker_policy=cv-prewarm\n',scenario_text(self.config))

    def test_unknown_policy_cannot_silently_fall_back(self):
        for policy in ('oracle','always-on',None,True):
            with self.subTest(policy=policy):
                self.config['brokerPolicy']=policy
                with self.assertRaises(ValueError): validate_config(self.config)

if __name__=='__main__': unittest.main()

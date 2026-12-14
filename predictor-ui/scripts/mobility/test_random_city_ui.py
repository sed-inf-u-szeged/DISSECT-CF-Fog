import unittest
import test_mobility_ui
from run_mobility_ui import validate_config, scenario_text

class RandomCityConfigurationTest(unittest.TestCase):
    def config(self, **changes):
        return test_mobility_ui.UiConfigurationTest().config(strategy='random-city', infrastructure='hungary-cities',
            cityPlacement='random-area', speedMin=20, speedMax=27.78, waypoints=[], **changes)

    def test_styles_seed_and_speed_are_saved_without_legacy_boundary(self):
        for style in ('smooth','balanced','varied'):
            cfg=validate_config(self.config(movementStyle=style))
            text=scenario_text(cfg)
            self.assertIn('movement_style='+style+'\n', text)
            self.assertIn('mobility_strategy=random_city\n', text)
            self.assertIn('seed=42\n', text)
            for key in ('radius_m=', 'start_latitude_deg=', 'waypoints_m=', 'route_repeats='):
                self.assertNotIn(key,text)
        self.assertEqual(validate_config(self.config())['movementStyle'],'balanced')

    def test_invalid_or_incompatible_inputs(self):
        for change in ({'movementStyle':'unknown'}, {'movementStyle':None}, {'speedMin':0},
                       {'speedMin':28}, {'speedMax':51}, {'speedMax':float('nan')},
                       {'speedMin':True}, {'cityPlacement':'distributed'},
                       {'infrastructure':'two-node'}, {'movementRangeMode':'all-cities'},
                       {'routeCities':['Sopron_fog2','Gyor_fog1']}, {'waypoints':[[0,0],[1000,0]]},
                       {'repeatRoute':True}):
            with self.subTest(change=change),self.assertRaises(ValueError):
                validate_config(dict(self.config(),**change))
        with self.assertRaises(ValueError):
            validate_config(dict(self.config(),strategy='random-walk'))

    def test_parallelism_does_not_change_movement_properties(self):
        self.assertEqual(scenario_text(self.config(workers=1)),scenario_text(self.config(workers=4)))
        self.assertEqual(scenario_text(self.config(models=[])),scenario_text(self.config(models=['IMM/Kalman'])))

if __name__=='__main__': unittest.main()

"""Regional movement must survive validation and launch serialization in metres."""
import unittest
from run_mobility_ui import validate_config, scenario_text


class RegionalMovementTest(unittest.TestCase):
    def config(self, **changes):
        return dict(dict(strategy='random-walk', devices=3, minutes=480, drainMinutes=1440, seed=42, latitude=47.7, longitude=16.6,
                         infrastructure='hungary-cities', cityPlacement='Sopron_fog2',
                         cityCoverageKm=20, speedMin=2, speedMax=6, radius=800,
                         capacityControl=True), **changes)

    def test_regional_radius_reaches_launch_file_without_kilometre_conversion(self):
        for radius in (800, 100000, 500000):
            cfg = self.config(radius=radius)
            self.assertTrue(validate_config(cfg)['capacityControl'])
            text = scenario_text(cfg)
            self.assertIn(f'radius_m={float(radius)}\n', text)
            self.assertIn('city_coverage_km=20\n', text)
            self.assertIn('speed_max_m_s=6.0\n', text)

    def test_rejects_out_of_range_missing_or_nonfinite_radius(self):
        for radius in (500001, 0, None, True, float('nan'), float('inf')):
            with self.subTest(radius=radius), self.assertRaises((ValueError, TypeError)):
                validate_config(self.config(radius=radius))

    def test_small_radius_still_needs_a_feasible_one_minute_step(self):
        for radius in (359, 360):
            with self.assertRaises(ValueError):
                validate_config(self.config(radius=radius))
        self.assertEqual(validate_config(self.config(radius=361))['radius'], 361)

    def test_two_node_range_remains_local(self):
        cfg = self.config(infrastructure='two-node', capacityControl=False)
        cfg.pop('cityPlacement'); cfg.pop('cityCoverageKm')
        self.assertEqual(validate_config({**cfg, 'radius': 10000})['radius'], 10000)
        with self.assertRaises(ValueError):
            validate_config({**cfg, 'radius': 10001})

    def test_region_setting_does_not_relax_coordinate_waypoints(self):
        cfg = self.config(strategy='nomadic', speed=15, repeatRoute=False,
                          waypoints=[[0, 0], [10001, 0]])
        with self.assertRaises(ValueError):
            validate_config(cfg)

    def test_city_return_payload_preserves_control_and_destinations(self):
        cfg = self.config(strategy='nomadic', speed=15, repeatRoute=False,
                          routeCities=['Sopron_fog2', 'Szombathely_fog2', 'Sopron_fog2'])
        self.assertTrue(validate_config(cfg)['capacityControl'])
        text = scenario_text(cfg)
        self.assertIn('route_cities=Sopron_fog2;Szombathely_fog2;Sopron_fog2\n', text)
        self.assertNotIn('radius_m=', text)
        self.assertNotIn('waypoints_m=', text)


if __name__ == '__main__':
    unittest.main()

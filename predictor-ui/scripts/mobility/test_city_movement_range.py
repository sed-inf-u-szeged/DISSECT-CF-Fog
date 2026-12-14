"""Auto radius is a launch parameter, never a forecast or a forced itinerary."""
import json
import math
from pathlib import Path
import re
import unittest

from city_movement_range import FOG_CITIES, all_city_radius, distance_m
from run_mobility_ui import validate_config, scenario_text


class CityMovementRangeTest(unittest.TestCase):
    def config(self, **changes):
        return dict(dict(strategy='random-walk', devices=9, minutes=480, drainMinutes=1440,
                         seed=42, latitude=47.7, longitude=16.6, infrastructure='hungary-cities',
                         cityPlacement='distributed', cityCoverageKm=30, speedMin=2,
                         speedMax=6, radius=800, movementRangeMode='all-cities',
                         capacityControl=True), **changes)

    def test_radius_uses_metres_and_spherical_distances(self):
        self.assertAlmostEqual(distance_m(('a', 0, 0), ('b', 0, 1)), 111319.490793, places=5)
        self.assertEqual(all_city_radius('distributed', 9), 384000)
        self.assertEqual(all_city_radius('Sopron_fog2', 9), 381000)
        self.assertEqual(all_city_radius('Gyor_fog1', 9), 306000)

    def test_all_origins_allow_every_fog_centre_with_margin(self):
        for origin in FOG_CITIES:
            radius = all_city_radius(origin[0], 9)
            self.assertLessEqual(radius, 500000)
            for target in FOG_CITIES:
                self.assertGreaterEqual(radius - distance_m(origin, target), 5000)
        self.assertEqual(all_city_radius('distributed', 1), 381000)
        self.assertEqual(all_city_radius('distributed', 100), 384000)

    def test_fog_catalog_matches_simulator_and_ui_order_coordinates(self):
        root = Path(__file__).resolve().parents[3]
        java = (root / 'simulator/src/main/java/hu/u_szeged/inf/fog/simulator/demo/CityTopology.java').read_text(encoding='utf-8')
        ts = (root / 'predictor-ui/ui/src/app/shared/simulation-setup.ts').read_text(encoding='utf-8')
        native = tuple((name, float(lat), float(lon)) for name, lat, lon, level in
                       re.findall(r'new NodeSpec\("([^"]+)",\s*([\d.]+),\s*([\d.]+),\s*(\d)\)', java) if level != '0')
        ui = tuple((name, float(lat), float(lon)) for name, lat, lon in
                   re.findall(r"\{id:'([^']+)',name:'[^']+',lat:([\d.]+),lon:([\d.]+)\}", ts))
        self.assertEqual(FOG_CITIES, native)
        self.assertEqual(FOG_CITIES, ui)

    def test_auto_resolves_stale_numeric_draft_and_freezes_launch_file(self):
        original = self.config(radius=1)
        cfg = validate_config(original)
        self.assertEqual(original['radius'], 1)
        self.assertEqual(cfg['radius'], 384000)
        text = scenario_text(cfg)
        self.assertIn('radius_m=384000.0\n', text)
        self.assertIn('city_coverage_km=30\n', text)
        self.assertNotIn('route_cities=', text)
        self.assertNotIn('route_coordinates=', text)
        self.assertEqual(validate_config(json.loads(json.dumps(cfg))), cfg)

    def test_auto_mode_can_resolve_radius_without_a_numeric_draft(self):
        cfg = self.config(); cfg.pop('radius')
        self.assertEqual(validate_config(cfg)['radius'], 384000)

    def test_custom_values_and_old_missing_mode_are_preserved(self):
        for mode in ('custom', None):
            cfg = self.config(radius=800, cityCoverageKm=20)
            if mode is None:
                cfg.pop('movementRangeMode')
            else:
                cfg['movementRangeMode'] = mode
            checked = validate_config(cfg)
            self.assertEqual(checked['radius'], 800)
            self.assertEqual(checked['cityCoverageKm'], 20)
        cfg.pop('cityCoverageKm')
        self.assertEqual(validate_config(cfg)['cityCoverageKm'], 20)

    def test_manual_values_still_need_valid_range_and_one_step_space(self):
        for radius in (0, 360, 500001, None, True, math.nan, math.inf):
            with self.subTest(radius=radius), self.assertRaises((ValueError, TypeError)):
                validate_config(self.config(movementRangeMode='custom', radius=radius))
        self.assertEqual(validate_config(self.config(movementRangeMode='custom', radius=361))['radius'], 361)

    def test_auto_area_does_not_change_physics_models_or_control(self):
        auto = validate_config(self.config())
        custom = validate_config(self.config(movementRangeMode='custom', radius=384000))
        auto.pop('movementRangeMode'); custom.pop('movementRangeMode')
        self.assertEqual(auto, custom)
        self.assertEqual(auto['speedMin'], 2); self.assertEqual(auto['speedMax'], 6)
        self.assertEqual(auto['capacityControl'], True)

    def test_rejects_bad_modes_incompatible_strategy_and_cloud_origins(self):
        for changes in ({'movementRangeMode': None}, {'movementRangeMode': True},
                        {'movementRangeMode': 'wrong'}, {'infrastructure': 'two-node'},
                        {'strategy': 'nomadic'}, {'cityPlacement': 'Budapest_cloud'},
                        {'cityPlacement': 'custom'}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                validate_config(self.config(**changes))

    def test_manual_two_node_profile_remains_supported(self):
        cfg = self.config(movementRangeMode='custom', infrastructure='two-node', capacityControl=False)
        cfg.pop('cityPlacement'); cfg.pop('cityCoverageKm')
        self.assertEqual(validate_config(cfg)['radius'], 800)


if __name__ == '__main__':
    unittest.main()

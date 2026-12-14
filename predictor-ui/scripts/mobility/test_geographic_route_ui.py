"""The submitted route must reach the simulator unchanged; city references are UI-only."""
import copy
import unittest
from run_mobility_ui import validate_config, scenario_text

class GeographicRouteUiTest(unittest.TestCase):
    def config(self):
        return dict(strategy='nomadic', devices=9, minutes=480, drainMinutes=120, seed=42,
                    latitude=47.68, longitude=16.65, infrastructure='hungary-cities',
                    cityPlacement='custom', cityCoverageKm=20, speed=15, repeatRoute=False,
                    waypoints=[], routeCoordinates=[[47.68,16.65],[47.25,16.7],[47.58,17.55]],
                    models=[], loadModels=[], workers=1, workerThreads=1, capacityControl=True)

    def test_exact_coordinates_reach_the_scenario(self):
        cfg=self.config(); before=copy.deepcopy(cfg); text=scenario_text(cfg)
        self.assertIn('route_latlon=47.68,16.65;47.25,16.7;47.58,17.55\n',text)
        self.assertIn('start_latitude_deg=47.68\n',text)
        self.assertIn('city_placement=custom\n',text)
        self.assertNotIn('route_cities=',text);self.assertNotIn('waypoints_m=',text)
        self.assertEqual(cfg,before);self.assertTrue(validate_config(cfg)['capacityControl'])

    def test_validation_does_not_alias_the_route(self):
        cfg=self.config(); validated=validate_config(cfg)
        validated['routeCoordinates'][0][0]=48
        self.assertEqual(cfg['routeCoordinates'][0],[47.68,16.65])

    def test_points_outside_all_fog_areas_are_valid(self):
        cfg=self.config();cfg.update(latitude=48.9,longitude=22.8,routeCoordinates=[[48.9,22.8],[48.8,22.7]])
        self.assertEqual(validate_config(cfg)['routeCoordinates'],cfg['routeCoordinates'])

    def test_region_edges_are_accepted(self):
        cfg=self.config();cfg.update(latitude=45,longitude=15,routeCoordinates=[[45,15],[49.5,23]])
        self.assertEqual(validate_config(cfg)['routeCoordinates'],cfg['routeCoordinates'])

    def test_start_must_be_explicit_and_match(self):
        for change in (dict(latitude=47.7),dict(longitude=16.6),dict(cityPlacement='Sopron_fog2'),dict(cityPlacement='distributed')):
            with self.subTest(change=change),self.assertRaises(ValueError):validate_config({**self.config(),**change})

    def test_rejects_mixed_and_non_fixed_modes(self):
        for change in (dict(strategy='random-walk'),dict(infrastructure='two-node'),
                       dict(routeCities=['Sopron_fog2','Gyor_fog1']),dict(waypoints=[[0,0],[1000,0]]),
                       dict(cityTrip='sopron-szombathely-return'),dict(referenceCity='Gyor_fog1')):
            with self.subTest(change=change),self.assertRaises(ValueError):validate_config({**self.config(),**change})
        cfg=self.config();del cfg['routeCoordinates']
        with self.assertRaises(ValueError):validate_config(cfg)

    def test_rejects_malformed_non_finite_and_out_of_region_points(self):
        for p in (None,[],[47],['47',16], [True,16], [float('nan'),16], [47,float('inf')],
                  [44.99,16],[49.51,16],[47,14.99],[47,23.01]):
            with self.subTest(point=p),self.assertRaises(ValueError):
                validate_config({**self.config(),'routeCoordinates':[[47.68,16.65],p]})

    def test_rejects_duplicate_and_too_short_segments(self):
        for end in ([47.68,16.65],[47.680001,16.65],[47.6801,16.65]):
            with self.subTest(end=end),self.assertRaises(ValueError):
                validate_config({**self.config(),'routeCoordinates':[[47.68,16.65],end]})

    def test_stop_return_and_repeat_remain_distinct(self):
        cfg=self.config();open_route=cfg['routeCoordinates'][:]
        self.assertFalse(validate_config(cfg)['repeatRoute'])
        cfg['repeatRoute']=True
        with self.assertRaises(ValueError):validate_config(cfg)
        cfg['routeCoordinates'].append(cfg['routeCoordinates'][0][:])
        self.assertTrue(validate_config(cfg)['repeatRoute'])
        cfg['repeatRoute']=False
        self.assertFalse(validate_config(cfg)['repeatRoute'])
        self.assertEqual(validate_config(cfg)['routeCoordinates'][:-1],open_route)

    def test_route_size_limits(self):
        cfg=self.config();a=cfg['routeCoordinates'][0];b=cfg['routeCoordinates'][1]
        cfg['routeCoordinates']=[a,b]*50
        self.assertEqual(len(validate_config(cfg)['routeCoordinates']),100)
        for route in ([a],[],[a,b]*50+[a]):
            with self.subTest(size=len(route)),self.assertRaises(ValueError):
                validate_config({**cfg,'routeCoordinates':route})

if __name__=='__main__':unittest.main()

"""Validate the public city-route payload independently of the renderer."""
import unittest
from run_mobility_ui import validate_config, scenario_text

class CityRouteUiTest(unittest.TestCase):
    def config(self):
        return dict(strategy='nomadic',devices=15,minutes=480,drainMinutes=1440,seed=42,
                    latitude=47.7,longitude=16.6,infrastructure='hungary-cities',cityPlacement='Sopron_fog2',cityCoverageKm=30,
                    speed=15,repeatRoute=True,waypoints=[],routeCities=['Sopron_fog2','Gyor_fog1','Sopron_fog2'],
                    loadModels=[],models=[],workers=4,workerThreads=1,loadProfile='debug')
    def test_emits_city_properties_without_relative_coordinates(self):
        cfg=self.config();text=scenario_text(cfg)
        self.assertIn('route_cities=Sopron_fog2;Gyor_fog1;Sopron_fog2\n',text)
        self.assertIn('route_repeats=true\n',text);self.assertNotIn('waypoints_m=',text)
        self.assertEqual(validate_config(cfg)['loadProfile'],'debug')
    def test_stop_and_return_once(self):
        cfg=self.config();cfg['repeatRoute']=False
        self.assertFalse(validate_config(cfg)['repeatRoute'])
        cfg['routeCities'].pop();self.assertEqual(len(validate_config(cfg)['routeCities']),2)
    def test_rejects_ambiguous_or_invalid_routes(self):
        changes=[dict(strategy='random-walk'),dict(cityTrip='sopron-szombathely-return',cityPlacement='distributed'),
                 dict(cityPlacement='distributed'),dict(infrastructure='two-node'),dict(waypoints=[[0,0],[200,0]]),
                 dict(routeCities=['Sopron_fog2','Sopron_fog2']),dict(routeCities=['Sopron_fog2','Budapest_cloud']),
                 dict(routeCities=['Sopron_fog2','Gyor_fog1']),dict(routeCities=['Sopron_fog2',None]),
                 dict(routeCities='Sopron_fog2'),dict(routeCities=[]),dict(repeatRoute=1),dict(speed=float('nan'))]
        for change in changes:
            with self.subTest(change=change),self.assertRaises(ValueError):validate_config({**self.config(),**change})
    def test_coordinate_route_limits_are_unchanged(self):
        cfg=self.config();del cfg['routeCities'];cfg['waypoints']=[[0,0],[10001,0],[0,0]]
        with self.assertRaises(ValueError):validate_config(cfg)

if __name__=='__main__':unittest.main()

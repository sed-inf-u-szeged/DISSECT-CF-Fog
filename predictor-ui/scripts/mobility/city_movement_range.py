"""Resolve an explicit all-city activity boundary before freezing the run config.

Coordinates/order match simulator.demo.CityTopology; checked by contract tests.
No route or future observation is supplied to prediction models here.
"""
import math

FOG_CITIES = (
    ('Sopron_fog2', 47.7, 16.6), ('Szombathely_fog2', 47.2, 16.6),
    ('Gyor_fog1', 47.6, 17.6), ('Szeged_fog2', 46.2, 20.1),
    ('Pecs_fog2', 46.0, 18.2), ('Kecskemet_fog1', 46.8, 19.7),
    ('Miskolc_fog2', 48.1, 20.7), ('Debrecen_fog2', 47.5, 21.6),
    ('Gyongyos_fog1', 47.7, 19.9),
)
ALL_CITY_MARGIN_M = 5000
REGIONAL_RADIUS_MAX_M = 500000


def distance_m(a, b):
    lat1, lat2 = math.radians(a[1]), math.radians(b[1])
    h = math.sin((lat2-lat1)/2)**2 + math.cos(lat1)*math.cos(lat2)*math.sin(math.radians(b[2]-a[2])/2)**2
    return 12756274 * math.asin(math.sqrt(max(0, min(1, h))))


def all_city_radius(placement, devices):
    if type(devices) is not int or not 1 <= devices <= 100:
        raise ValueError('All-city radius requires 1 to 100 devices')
    origins = FOG_CITIES[:min(devices, len(FOG_CITIES))] if placement == 'distributed' else tuple(
        c for c in FOG_CITIES if c[0] == placement)
    if not origins:
        raise ValueError('All-city radius requires a known fog starting city')
    farthest = max(distance_m(a, b) for a in origins for b in FOG_CITIES)
    radius = math.ceil((farthest + ALL_CITY_MARGIN_M) / 1000) * 1000
    if radius > REGIONAL_RADIUS_MAX_M:
        raise ValueError('All-city radius exceeds the supported regional limit; choose a custom scenario')
    return radius

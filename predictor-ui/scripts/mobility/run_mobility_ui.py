"""One UI-owned mobility run, using the existing audited multi-device runner."""
import argparse
import contextlib
import errno
import json
import math
import os
from pathlib import Path
import signal
import sys
import tempfile
import time


# Retry only access/sharing errors; total backoff is bounded to 3.375 seconds.
PROGRESS_RETRY_DELAYS = (.025, .05, .1, .2) + (.25,) * 12


def write_progress(path, state):
    """Publish a complete JSON snapshot, retaining the old snapshot while locked."""
    data = json.dumps(state, allow_nan=False) + '\n'
    temporary = None
    try:
        # Close before replace on Windows; unique names avoid stale progress.tmp files.
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', newline='\n',
                                         dir=path.parent, prefix='progress-', suffix='.tmp',
                                         delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(data)
        for attempt in range(len(PROGRESS_RETRY_DELAYS) + 1):
            try:
                os.replace(temporary, path)
                return
            except OSError as error:
                retryable = (getattr(error, 'winerror', None) in (5, 32, 33)
                             or error.errno in (errno.EACCES, errno.EPERM))
                if not retryable or attempt == len(PROGRESS_RETRY_DELAYS):
                    raise
                time.sleep(PROGRESS_RETRY_DELAYS[attempt])
    finally:
        if temporary is not None:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                # Cleanup must not hide the original write/replace error.
                pass


def publish_progress(session, state, stage, **details):
    state.update(stage=stage, **details)
    if stage == 'FAILED':
        # Keep the real cause even if writing the failure snapshot also fails.
        print('Mobility UI run failed: ' + str(state.get('error', 'unknown error')),
              file=sys.stderr, flush=True)
    try:
        write_progress(session / 'progress.json', state)
    except OSError as error:
        if stage not in ('FAILED', 'CANCELLED'):
            raise
        print('Could not publish ' + stage + ' progress: ' + str(error),
              file=sys.stderr, flush=True)


def validate_config(value):
    if not isinstance(value, dict):
        raise ValueError('Expected a mobility configuration')
    allowed = {'strategy', 'devices', 'minutes', 'drainMinutes', 'seed', 'latitude', 'longitude',
               'speedMin', 'speedMax', 'radius', 'speed', 'waypoints', 'repeatRoute', 'models',
               'loadModels', 'loadProfile', 'loadEpochs', 'infrastructure', 'cityPlacement', 'cityCoverageKm', 'deviceWorkload',
               'cityTrip', 'cityTripSpeed', 'brokerPolicy', 'workers', 'workerThreads', 'routeCities', 'routeCoordinates', 'capacityControl', 'movementRangeMode', 'controlMobilityModel', 'controlLoadModel', 'movementStyle'}
    if set(value) - allowed:
        raise ValueError('Unknown mobility setting')
    cfg = dict(value)
    cfg['capacityControl'] = cfg.get('capacityControl', False)
    if type(cfg['capacityControl']) is not bool:
        raise ValueError('capacityControl must be boolean')
    cfg['brokerPolicy'] = cfg.get('brokerPolicy', 'reactive')
    if cfg['brokerPolicy'] not in ('reactive', 'cv-prewarm'):
        raise ValueError('Broker policy must be reactive or cv-prewarm')
    cfg['deviceWorkload'] = cfg.get('deviceWorkload', 'constant')
    if cfg['deviceWorkload'] not in ('constant', 'periodic-burst', 'periodic-noisy'):
        raise ValueError('Choose Constant, Periodic bursts or Periodic + noise for device workload')
    from mobility_comparison_models import validate_methods
    cfg["models"] = validate_methods(cfg.get("models", []))
    from node_load_worker import validate_options
    cfg['loadModels'] = cfg.get('loadModels', [])
    cfg['loadProfile'] = cfg.get('loadProfile', 'candidate')
    cfg['loadEpochs'] = cfg.get('loadEpochs', 40)
    validate_options(cfg['loadModels'], cfg['loadProfile'], cfg['loadEpochs'])
    from control_model_config import validate_selection
    cfg['controlMobilityModel'], cfg['controlLoadModel'] = validate_selection(
        cfg.get('controlMobilityModel', 'legacy'), cfg.get('controlLoadModel', 'legacy'),
        cfg['models'], cfg['loadModels'], cfg['capacityControl'])
    if cfg.get('strategy') not in ('random-walk', 'random-city', 'nomadic'):
        raise ValueError('Choose Random cities, Random walk or Fixed route')
    def number(name, low, high, integer=False):
        x = cfg.get(name)
        if isinstance(x, bool) or not isinstance(x, (int, float)) or not math.isfinite(x) or not low <= x <= high or (integer and int(x) != x):
            raise ValueError('%s must be %s to %s' % (name, low, high))
        cfg[name] = int(x) if integer else float(x)
    for key, low, high in [('devices', 1, 100), ('minutes', 104, 1440), ('drainMinutes', 1, 1440), ('seed', 0, 2147483647)]:
        number(key, low, high, True)
    cfg['workers'] = cfg.get('workers', 1)
    cfg['workerThreads'] = cfg.get('workerThreads', 1)
    number('workers', 1, cfg['devices'], True)
    number('workerThreads', 1, 8, True)
    if cfg['workers'] not in (1, 2, 4):
        raise ValueError('Choose 1, 2 or 4 mobility prediction workers')
    number('latitude', -85, 85); number('longitude', -180, 180)
    cfg['infrastructure'] = cfg.get('infrastructure', 'two-node')
    if cfg['infrastructure'] not in ('two-node', 'hungary-cities'):
        raise ValueError('Unknown infrastructure')
    if 'movementRangeMode' in cfg:
        if cfg['movementRangeMode'] not in ('all-cities', 'custom'):
            raise ValueError('Choose automatic or custom movement radius')
        if cfg['strategy'] != 'random-walk':
            raise ValueError('movementRangeMode applies only to random-walk movement')
        if cfg['movementRangeMode'] == 'all-cities' and cfg['infrastructure'] != 'hungary-cities':
            raise ValueError('All-city radius requires the Hungary city network')
    if cfg['infrastructure'] == 'hungary-cities':
        cfg['cityPlacement'] = cfg.get('cityPlacement', 'random-area' if cfg['strategy'] == 'random-city' else 'distributed')
        cities = ('Sopron_fog2', 'Szombathely_fog2', 'Gyor_fog1', 'Szeged_fog2', 'Pecs_fog2',
                  'Kecskemet_fog1', 'Miskolc_fog2', 'Debrecen_fog2', 'Gyongyos_fog1')
        if cfg['cityPlacement'] not in ('distributed', 'custom', 'random-area', *cities):
            raise ValueError('Choose a fog city or distribute devices across all nine fog cities')
        cfg['cityCoverageKm'] = cfg.get('cityCoverageKm', 20)
        number('cityCoverageKm', 1, 100, True)
    if cfg['strategy'] == 'random-city':
        if cfg['infrastructure'] != 'hungary-cities' or cfg.get('cityPlacement') != 'random-area':
            raise ValueError('Random cities require the Hungary network and random-area placement')
        cfg['movementStyle'] = cfg.get('movementStyle', 'balanced')
        if cfg['movementStyle'] not in ('smooth', 'balanced', 'varied'):
            raise ValueError('Choose Smooth, Balanced or Varied movement')
        if cfg.get('waypoints') not in (None, []) or cfg.get('repeatRoute') not in (None, False):
            raise ValueError('Random cities cannot contain a fixed route')
    elif 'movementStyle' in cfg or cfg.get('cityPlacement') == 'random-area':
        raise ValueError('Movement style and random-area placement require Random cities')
    cfg['cityTrip'] = cfg.get('cityTrip', 'local')
    if cfg['cityTrip'] not in ('local', 'sopron-szombathely-return'):
        raise ValueError('Unknown city trip')
    if cfg['cityTrip'] != 'local':
        if cfg['infrastructure'] != 'hungary-cities' or cfg['cityPlacement'] != 'distributed' or cfg['strategy'] != 'nomadic':
            raise ValueError('City trips require Hungary cities, distributed placement and Nomadic')
        cfg['cityTripSpeed'] = cfg.get('cityTripSpeed', 15)
        number('cityTripSpeed', .1, 50)
    elif 'cityTripSpeed' in cfg:
        raise ValueError('cityTripSpeed requires a city trip')
    if cfg.get('cityPlacement') == 'custom' and 'routeCoordinates' not in cfg:
        raise ValueError('Custom placement requires an explicit geographic fixed route')
    if 'routeCoordinates' in cfg:
        if cfg['infrastructure'] != 'hungary-cities' or cfg['strategy'] != 'nomadic' or cfg['cityTrip'] != 'local' or cfg.get('cityPlacement') != 'custom':
            raise ValueError('Geographic routes require Hungary cities, fixed movement and custom placement')
        if 'routeCities' in cfg or cfg.get('waypoints') not in (None, []):
            raise ValueError('Geographic routes cannot also contain city stops or relative waypoints')
        points = cfg['routeCoordinates']
        if not isinstance(points, list) or not 2 <= len(points) <= 100:
            raise ValueError('Provide 2 to 100 latitude/longitude points including the start')
        for point in points:
            if not isinstance(point, list) or len(point) != 2 or any(type(x) not in (int, float) or not math.isfinite(x) for x in point):
                raise ValueError('Each route point must be a finite latitude/longitude pair')
            if not 45 <= point[0] <= 49.5 or not 15 <= point[1] <= 23:
                raise ValueError('Route coordinates must be within the simulation region: latitude 45–49.5, longitude 15–23')
        if points[0] != [cfg['latitude'], cfg['longitude']]:
            raise ValueError('The route start must match the configured device coordinates')
        def distance(a, b):
            lat1, lat2 = math.radians(a[0]), math.radians(b[0])
            h = math.sin((lat2-lat1)/2)**2 + math.cos(lat1)*math.cos(lat2)*math.sin(math.radians(b[1]-a[1])/2)**2
            return 12756274 * math.asin(math.sqrt(max(0, min(1, h))))
        distances = [distance(a, b) for a, b in zip(points, points[1:])]
        if min(distances) < 1 or sum(distances) < 100:
            raise ValueError('Adjacent waypoints must be at least 1 m apart; route length at least 100 m')
        number('speed', .1, 50)
        if type(cfg.get('repeatRoute')) is not bool:
            raise ValueError('repeatRoute must be boolean')
        if cfg['repeatRoute'] and (len(points) < 3 or points[-1] != points[0]):
            raise ValueError('A repeating route must return to its starting coordinates')
        cfg['routeCoordinates'] = [list(p) for p in points]
        return cfg
    if 'routeCities' in cfg:
        cities = ('Sopron_fog2', 'Szombathely_fog2', 'Gyor_fog1', 'Szeged_fog2', 'Pecs_fog2',
                  'Kecskemet_fog1', 'Miskolc_fog2', 'Debrecen_fog2', 'Gyongyos_fog1')
        route = cfg['routeCities']
        if cfg['infrastructure'] != 'hungary-cities' or cfg['strategy'] != 'nomadic' or cfg['cityTrip'] != 'local':
            raise ValueError('City destinations require Hungary cities and fixed-route movement, without a legacy city trip')
        if not isinstance(route, list) or not 2 <= len(route) <= 100 or any(type(c) is not str or c not in cities for c in route):
            raise ValueError('Provide 2 to 100 known fog cities, including the start')
        if cfg['cityPlacement'] != route[0]:
            raise ValueError('The first city must match the starting location for all devices')
        if any(a == b for a,b in zip(route,route[1:])):
            raise ValueError('Consecutive city destinations must differ')
        if cfg.get('waypoints') not in (None, []):
            raise ValueError('Choose city destinations or relative coordinates, not both')
        number('speed', .1, 50)
        if type(cfg.get('repeatRoute')) is not bool:
            raise ValueError('repeatRoute must be boolean')
        if cfg['repeatRoute'] and (len(route) < 3 or route[-1] != route[0]):
            raise ValueError('A repeating city route must return to its starting city')
        return cfg
    if cfg['strategy'] == 'random-city':
        number('speedMin', .1, 50); number('speedMax', cfg['speedMin'], 50)
    elif cfg['strategy'] == 'random-walk':
        number('speedMin', 0, 50); number('speedMax', cfg['speedMin'], 50)
        if cfg.get('movementRangeMode') == 'all-cities':
            from city_movement_range import all_city_radius
            cfg['radius'] = all_city_radius(cfg['cityPlacement'], cfg['devices'])
        number('radius', 1, 500000 if cfg['infrastructure'] == 'hungary-cities' else 10000)
        if cfg['radius'] <= cfg['speedMax'] * 60:
            raise ValueError('Radius must exceed maximum speed × 60 seconds')
    else:
        number('speed', .1, 50)
        if type(cfg.get('repeatRoute')) is not bool:
            raise ValueError('repeatRoute must be boolean')
        points = cfg.get('waypoints')
        if not isinstance(points, list) or not 2 <= len(points) <= 100:
            raise ValueError('Provide 2 to 100 waypoints')
        for point in points:
            if not isinstance(point, list) or len(point) != 2 or any(type(x) not in (int, float) or not math.isfinite(x) or abs(x) > 10000 for x in point):
                raise ValueError('Each waypoint must be an east/north pair within ±10,000 m')
        if points[0] != [0, 0]:
            raise ValueError('The first waypoint must be 0,0')
        distances = [math.dist(a,b) for a,b in zip(points,points[1:])]
        if min(distances) < 1 or sum(distances) < 100:
            raise ValueError('Adjacent waypoints must be at least 1 m apart; route length at least 100 m')
        if cfg['repeatRoute'] and (len(points) < 3 or points[-1] != [0, 0]):
            raise ValueError('A repeating route must return to 0,0')
    return cfg


def scenario_text(cfg):
    cfg = validate_config(cfg)
    data = dict(scenario_name='ui-' + cfg['strategy'], seed=cfg['seed'],
                mobility_strategy=cfg['strategy'].replace('-', '_'), start_latitude_deg=cfg['latitude'],
                start_longitude_deg=cfg['longitude'])
    data['infrastructure'] = cfg['infrastructure']
    data['broker_policy'] = cfg['brokerPolicy']
    data['device_workload'] = cfg['deviceWorkload']
    if cfg['infrastructure'] == 'hungary-cities':
        data.update(city_placement=cfg['cityPlacement'], city_coverage_km=cfg['cityCoverageKm'])
        if cfg['cityTrip'] != 'local':
            data.update(city_trip=cfg['cityTrip'], city_trip_speed_m_s=cfg['cityTripSpeed'])
    if cfg['strategy'] == 'random-city':
        data.pop('start_latitude_deg'); data.pop('start_longitude_deg')
        data.update(speed_min_m_s=cfg['speedMin'], speed_max_m_s=cfg['speedMax'], movement_style=cfg['movementStyle'])
    elif cfg['strategy'] == 'random-walk':
        data.update(speed_min_m_s=cfg['speedMin'], speed_max_m_s=cfg['speedMax'], radius_m=cfg['radius'])
    else:
        data.update(speed_m_s=cfg['speed'], route_repeats=str(cfg['repeatRoute']).lower())
        if 'routeCoordinates' in cfg:
            data['route_latlon'] = ';'.join(','.join(str(x) for x in p) for p in cfg['routeCoordinates'])
        elif 'routeCities' in cfg:
            data['route_cities'] = ';'.join(cfg['routeCities'])
        else:
            data['waypoints_m'] = ';'.join(','.join(str(x) for x in p) for p in cfg['waypoints'])
    return ''.join('%s=%s\n' % item for item in data.items())


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True, type=Path)
    parser.add_argument('--session', required=True, type=Path)
    parser.add_argument('--project-root', required=True, type=Path)
    args = parser.parse_args(argv)
    session = args.session.resolve()
    session.mkdir(parents=True, exist_ok=True)
    state = {'schema_version':1, 'stage':'PREPARING'}
    def progress(stage, **details):
        publish_progress(session, state, stage, **details)
    def stop(*_):
        # The JVM uses its own process group; terminate all descendants explicitly.
        try:
            import psutil
            for child in reversed(psutil.Process().children(recursive=True)):
                try: child.kill()
                except psutil.Error: pass
        finally:
            raise KeyboardInterrupt()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        cfg = validate_config(json.loads(args.config.read_text(encoding='utf-8-sig')))
        root = args.project_root.resolve()
        from capacity_control_launch import ui_capacity_file
        capacity_file = ui_capacity_file(cfg, session)
        jar = root / 'simulator/target/dissect-cf-fog-1.0.0-SNAPSHOT-jar-with-dependencies.jar'
        if not jar.is_file() or not (root / 'simulator/target/classes').is_dir():
            raise ValueError('Build the simulator first: mvn -f simulator/pom.xml package -DskipTests')
        (session / 'effective-config.json').write_text(json.dumps(cfg, indent=2) + '\n', encoding='utf-8')
        os.environ['MOBILITY_LIVE_FILE'] = str(session / 'live.jsonl')
        progress('PREPARING', effective_config=cfg)
        with (session / 'runner.log').open('w', encoding='utf-8', buffering=1) as log, contextlib.redirect_stdout(log), contextlib.redirect_stderr(log):
            from run_mobility_multi import main as run
            result = run(['--project-root', str(root), '--devices', str(cfg['devices']), '--minutes', str(cfg['minutes']),
                          '--workers', str(cfg['workers']), '--worker-threads', str(cfg['workerThreads']),
                          '--drain-minutes', str(cfg['drainMinutes']), '--strategy', cfg['strategy'], '--repeats', '1',
                          '--load-profile', cfg['loadProfile'], '--load-epochs', str(cfg['loadEpochs']),
                          '--load-models', *cfg['loadModels'], '--comparison-models', *cfg['models'],
                          '--control-mobility-model', cfg['controlMobilityModel'], '--control-load-model', cfg['controlLoadModel'],
                          *(['--capacity-control', str(capacity_file)] if capacity_file else [])],
                         scenario_override=scenario_text(cfg), progress=progress)
        return result
    except KeyboardInterrupt:
        progress('CANCELLED')
        return 130
    except Exception as error:
        progress('FAILED', error=str(error))
        return 1


if __name__ == '__main__':
    raise SystemExit(main())

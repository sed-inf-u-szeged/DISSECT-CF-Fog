"""Audit a controlled city handover using recorded observations and upload counters.

Queue size and device upload arrivals are different measurements. A successful
handover need not make a larger queue: compute/offloading may drain it promptly.
"""
import csv
import hashlib
import json
from pathlib import Path
import statistics

A = 'Sopron_fog2'
B = 'Szombathely_fog2'
TRIP = 'sopron-szombathely-return'


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read_json(path):
    return json.loads(Path(path).read_text(encoding='utf-8-sig'))


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def rows(path):
    with Path(path).open(encoding='utf-8-sig', newline='') as stream:
        return list(csv.DictReader(stream))


def properties(path):
    return dict(line.split('=', 1) for line in Path(path).read_text(encoding='utf-8-sig').splitlines()
                if line.strip() and not line.lstrip().startswith('#') and '=' in line)


def inspect_run(output):
    output = Path(output).resolve()
    manifest = read_json(output / 'multi-device.json')
    require(manifest.get('status') == 'COMPLETE' and manifest.get('accounting_check') == 'passed',
            'Simulation or byte accounting is not complete: ' + str(output))
    audit = read_json(output / 'audit.json')
    require(audit.get('status') == 'COMPLETE' and audit.get('accounting') == 'PASSED'
            and audit.get('saved_model_replay') == 'PASSED' and audit.get('feature_isolation') == 'PASSED',
            'The existing simulation/model audit must pass first')
    require(manifest.get('connection_control') is False, 'This pilot must use the existing reactive connection policy')
    entries = manifest.get('devices', [])
    require(len(entries) == manifest['device_count'], 'Incomplete device manifest')
    devices, events = [], []
    evidence = {name: digest(output / name) for name in (
        'multi-device.json', 'audit.json', 'scenario-effective.properties', 'node_load_samples.csv',
        'node_topology.json', 'device_demand_schedule.csv', 'run.properties')}
    for index, entry in enumerate(entries):
        device = str(index)
        require(str(entry.get('device_id')) == device and entry.get('path') == 'devices/' + device,
                'Unexpected device path or order')
        sample_path = output / entry['path'] / 'mobility_samples.csv'
        require(sample_path.resolve().is_relative_to(output), 'Sample path escapes the result folder')
        samples = rows(sample_path)
        require(len(samples) == manifest['expected_observations_per_device'], 'Incomplete observed device history')
        evidence[str(sample_path.relative_to(output)).replace('\\', '/')] = digest(sample_path)
        previous_time, previous_node, connected_once = None, None, False
        visited, changes, gaps = [], [], 0
        for sample in samples:
            require(sample['run_id'] == manifest['run_id'] and sample['device_id'] == device, 'Mixed run/device samples')
            time_ms = int(sample['time_ms'])
            require(previous_time is None or time_ms - previous_time == 60000, 'Device history is not on the 60-second grid')
            previous_time = time_ms
            node = sample['current_node']
            if node == 'NONE':
                gaps += int(connected_once)
                continue
            connected_once = True
            if node not in visited:
                visited.append(node)
            if previous_node is not None and node != previous_node:
                event = dict(device_id=device, time_ms=time_ms, time_min=time_ms / 60000,
                             from_node=previous_node, to_node=node)
                changes.append(event); events.append(event)
            previous_node = node
        require(visited, 'A device never connected to a fog node')
        devices.append(dict(device_id=device, start_node=entry['start_node'],
                            movement_profile=entry.get('movement_profile', 'local'), visited_nodes=visited,
                            handovers=changes, disconnected_samples_after_first_connection=gaps,
                            first_observed_min=int(samples[0]['time_ms']) / 60000,
                            last_observed_min=int(samples[-1]['time_ms']) / 60000))
    return dict(output=str(output), run_id=manifest['run_id'], device_count=manifest['device_count'],
                duration_ms=manifest['duration_ms'], generated_bytes=manifest['generated_bytes'],
                uploaded_bytes=manifest['upload_completed_bytes'], devices=devices,
                events=sorted(events, key=lambda e: (e['time_ms'], int(e['device_id']))), evidence_sha256=evidence)


def node_window(output, start_min=45, end_min=55):
    data = rows(Path(output) / 'node_load_samples.csv')
    result = {}
    for node in (A, B):
        selected = [r for r in data if r['node_id'] == node and start_min * 60000 <= int(r['time_ms']) <= end_min * 60000]
        require(len(selected) == end_min - start_min + 1, 'Missing node samples in the comparison interval')
        times = [int(r['time_ms']) for r in selected]
        require(times == list(range(start_min * 60000, (end_min + 1) * 60000, 60000)), 'Misaligned node samples')
        upload = [int(r['device_upload_completed_bytes_derived']) for r in selected]
        waiting = [int(r['waiting_assignment_bytes']) for r in selected]
        connected = [int(r['connected_devices']) for r in selected]
        require(all(a <= b for a, b in zip(upload, upload[1:])) and min(waiting + connected) >= 0,
                'Invalid cumulative upload counter or negative observed load')
        result[node] = dict(upload_arrivals_bytes=upload[-1] - upload[0],
                            mean_connected_devices=statistics.mean(connected),
                            mean_waiting_bytes=statistics.mean(waiting), peak_waiting_bytes=max(waiting))
    return result


def compare(control, travelling):
    """Both outputs must already have passed the existing end-to-end runner audit."""
    control, travelling = Path(control), Path(travelling)
    base, trip = inspect_run(control), inspect_run(travelling)
    before, after = (properties(p / 'scenario-effective.properties') for p in (control, travelling))
    require(before.get('city_trip', 'local') == 'local' and after.get('city_trip') == TRIP,
            'Expected a local control and the explicit Sopron/Szombathely return trip')
    strip_trip = lambda cfg: {k: v for k, v in cfg.items() if k not in ('city_trip', 'city_trip_speed_m_s')}
    require(strip_trip(before) == strip_trip(after), 'Paired scenarios differ beyond the city trip')
    require(before.get('infrastructure') == 'hungary-cities' and before.get('city_placement') == 'distributed'
            and float(before['city_coverage_km']) == 30 and before.get('device_workload') == 'constant'
            and float(after['city_trip_speed_m_s']) == 15, 'Unexpected controlled-pilot configuration')
    require(base['device_count'] == trip['device_count'] == 15 and base['duration_ms'] == trip['duration_ms'] == 7200000,
            'This acceptance comparison is defined for 15 devices and 120 movement minutes')
    require(base['generated_bytes'] == trip['generated_bytes'] == base['uploaded_bytes'] == trip['uploaded_bytes'],
            'The paired runs must generate and deliver the same total bytes')
    require(demand_trace(control) == demand_trace(travelling), 'The paired runs have different generated demand traces')
    require(digest_without_run_id(control / 'node_topology.json') == digest_without_run_id(travelling / 'node_topology.json'),
            'Node hardware, coverage or topology differs between the paired runs')
    require(not base['events'], 'The local control unexpectedly changed nodes')
    travellers = []
    for device in trip['devices']:
        require(device['disconnected_samples_after_first_connection'] == 0,
                'Unexpected observed disconnection in this overlapping-coverage pilot: device ' + device['device_id'])
        if device['start_node'] == A:
            require(device['movement_profile'] == TRIP, 'A Sopron device did not use the corridor profile')
            require(device['visited_nodes'] == [A, B], 'Traveller did not visit the two intended cities')
            transitions = [(e['from_node'], e['to_node']) for e in device['handovers']]
            require((A, B) in transitions and (B, A) in transitions, 'Expected outward and return handovers')
            travellers.append(device['device_id'])
        else:
            require(device['movement_profile'] == 'local' and device['visited_nodes'] == [device['start_node']]
                    and not device['handovers'], 'A local device left its expected node')
    require(travellers == ['0', '9'], 'Unexpected traveller assignment')
    require(all(d['disconnected_samples_after_first_connection'] == 0 for d in base['devices']),
            'The control contains observed disconnections')
    a, b = node_window(control), node_window(travelling)
    require(b[A]['mean_connected_devices'] < a[A]['mean_connected_devices']
            and b[B]['mean_connected_devices'] > a[B]['mean_connected_devices'], 'Expected device-count transfer is absent')
    require(b[A]['upload_arrivals_bytes'] < a[A]['upload_arrivals_bytes']
            and b[B]['upload_arrivals_bytes'] > a[B]['upload_arrivals_bytes'], 'Expected upload-arrival transfer is absent')
    return dict(status='PASSED', control=base, travelling=trip, traveller_ids=travellers,
                comparison_interval_min=[45, 55], control_nodes=a, travelling_nodes=b,
                interpretation='New device uploads move to the receiving node. Queue peaks and model quality are not acceptance requirements.',
                coverage='Observed once per minute; does not certify sub-minute seamless connectivity.',
                prediction_control=False)


def digest_without_run_id(path):
    value = read_json(path)
    value.pop('run_id', None)
    return hashlib.sha256(json.dumps(value, sort_keys=True, allow_nan=False).encode()).hexdigest()


def demand_trace(output):
    data = rows(Path(output) / 'device_demand_schedule.csv')
    trace = sorted((int(r['device_id']), int(r['measurement_index']), int(r['measurement_started_ms']), int(r['bytes'])) for r in data)
    require(len({(r[0], r[1]) for r in trace}) == len(trace) and trace, 'Missing or duplicate generated-demand samples')
    return trace


def verify_evidence(inspection):
    root = Path(inspection['output']).resolve()
    for relative, expected in inspection['evidence_sha256'].items():
        path = root / relative
        require(path.resolve().is_relative_to(root) and path.is_file() and digest(path) == expected,
                'Earlier validation evidence is missing or changed: ' + relative)


def write_tables(report, folder):
    folder = Path(folder)
    with (folder / 'handover-events.csv').open('w', newline='', encoding='utf-8-sig') as stream:
        writer = csv.DictWriter(stream, fieldnames=['device_id', 'time_ms', 'time_min', 'from_node', 'to_node'])
        writer.writeheader(); writer.writerows(report['travelling']['events'])
    with (folder / 'node-arrival-comparison.csv').open('w', newline='', encoding='utf-8-sig') as stream:
        fields = ['case', 'node', 'start_min', 'end_min', 'upload_arrivals_bytes', 'mean_connected_devices',
                  'mean_waiting_bytes', 'peak_waiting_bytes']
        writer = csv.DictWriter(stream, fieldnames=fields); writer.writeheader()
        for label in ('control', 'travelling'):
            for node, values in report[label + '_nodes'].items():
                writer.writerow(dict(case=label, node=node, start_min=45, end_min=55, **values))

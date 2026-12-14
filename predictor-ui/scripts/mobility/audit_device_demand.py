"""Reconstruct actual device payloads from seed/device/measurement; no learned model is used."""
import csv
import hashlib
import json
from collections import defaultdict
from pathlib import Path


def properties(path):
    data = {}
    for line in Path(path).read_text(encoding='utf-8-sig').splitlines():
        line = line.strip()
        if line and not line.startswith(('#', '!')) and '=' in line:
            key, value = line.split('=', 1)
            data[key.strip()] = value.strip()
    return data


def demand_bytes(profile, device, index, seed):
    if device < 0 or index < 0:
        raise ValueError('Negative demand index')
    if profile == 'constant':
        return 100
    if profile not in ('periodic-burst', 'periodic-noisy'):
        raise ValueError('Unknown device workload: ' + profile)
    phase = (index % 32 + (device % 32) * 3) % 32
    baseline = 100 + 200 * max(0, 9 - abs(phase - 16))
    if profile == 'periodic-burst':
        return baseline
    counter = 'dissect-demand-noise-v1:%d:%d:%d' % (seed, device, index)
    value = int.from_bytes(hashlib.sha256(counter.encode('utf-8')).digest()[:8], 'big')
    return baseline * (100 + value % 41 - 20) // 100


def audit(output):
    output = Path(output)
    config = properties(output / 'scenario-effective.properties')
    meta = properties(output / 'run.properties')
    manifest = json.loads((output / 'multi-device.json').read_text(encoding='utf-8'))
    profile, seed = config.get('device_workload', 'constant'), int(config['seed'])
    if meta.get('device_workload', 'constant') != profile or int(meta['seed']) != seed:
        raise ValueError('Demand configuration differs from recorded run metadata')
    if profile == 'periodic-noisy' and not (
            meta.get('device_workload_noise_algorithm') == 'sha256-counter-percent-v1'
            and meta.get('device_workload_random_stream') == 'INDEPENDENT_SEED_DEVICE_MEASUREMENT'
            and meta.get('device_workload_noise_percent') == '20'
            and int(meta.get('device_workload_noise_seed', -1)) == seed):
        raise ValueError('Noisy workload metadata is missing or unsupported')
    groups = defaultdict(list)
    with (output / 'device_demand_schedule.csv').open(encoding='utf-8-sig', newline='') as stream:
        for row in csv.DictReader(stream):
            device, index, size, started = (int(row[k]) for k in (
                'device_id', 'measurement_index', 'bytes', 'measurement_started_ms'))
            expected = demand_bytes(profile, device, index, seed)
            if size != expected:
                raise ValueError('Demand mismatch: device %d measurement %d: %d != %d' % (device, index, size, expected))
            previous = groups[device]
            if index != len(previous) or (previous and started != previous[-1][0] + 60000):
                raise ValueError('Missing, repeated or non-minute demand measurement: device %d' % device)
            previous.append((started, size))
    if set(groups) != set(range(manifest['device_count'])):
        raise ValueError('Demand schedule does not contain every device exactly once by ID')
    total = sum(size for group in groups.values() for _, size in group)
    for name, value in [('manifest generated', manifest['generated_bytes']),
                        ('manifest uploaded', manifest['upload_completed_bytes']),
                        ('metadata generated', meta['generated_bytes']),
                        ('metadata assigned', meta['assigned_bytes_final'])]:
        if total != int(value):
            raise ValueError('Scheduled demand does not match %s bytes' % name)
    return dict(status='PASSED', workload=profile, seed=seed, generated_bytes=total,
                exact_payload_reconstruction=True, schedule_equals_generated_uploaded_assigned=True,
                noise_percent=20 if profile == 'periodic-noisy' else 0,
                devices=[dict(device_id=d, measurements=len(v), total_bytes=sum(b for _, b in v),
                              first_time_ms=v[0][0], last_time_ms=v[-1][0],
                              minimum_bytes=min(b for _, b in v), maximum_bytes=max(b for _, b in v))
                         for d, v in sorted(groups.items())])

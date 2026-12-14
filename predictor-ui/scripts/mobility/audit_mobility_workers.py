"""Audit independent process ownership and measured operation overlap."""
from build_mobility_windows import read_json, require


def audit_pool(output, manifest, worker, timings):
    path = output / 'worker-pool.json'
    # Preserve the reader for already completed runs created before pool support.
    if not path.exists() and manifest.get('worker_processes', 1) == 1 and 'pid' not in worker:
        return {'status': 'LEGACY_SINGLE_WORKER'}
    pool = read_json(path)
    count, expected = manifest['device_count'], manifest['expected_observations_per_device']
    workers = pool['worker_processes']
    require(type(workers) is int and workers in (1, 2, 4) and workers <= count,
            'Invalid worker count')
    scheduling = 'SEQUENTIAL_SHARED_WORKER' if workers == 1 else 'BARRIER_DEVICE_PARTITION_V1'
    for record in (pool, manifest, worker):
        require(record['status'] == 'COMPLETE' and record['run_id'] == manifest['run_id']
                and record['worker_processes'] == workers and record['scheduling'] == scheduling,
                'Worker pool completion or identity differs')
    require(pool['scope'] == 'MOBILITY_SHADOW_ONLY_CV_PREWARM_REMAINS_SYNCHRONOUS'
            and pool['simulated_compute_latency_ms'] == 0
            and pool['barrier_interval_ms'] == (0 if workers == 1 else 60000), 'Unexpected execution scope')
    assignment = pool['assignment']
    require([a['device_id'] for a in assignment] == [str(i) for i in range(count)], 'Incomplete device assignment')
    shards = [worker] if workers == 1 else [read_json(output / 'workers' / str(i) / 'multi-worker.json') for i in range(workers)]
    pids = []
    threads = set()
    aggregate = {}
    for index, shard in enumerate(shards):
        owned = [str(i) for i in range(index, count, workers)]
        require(shard['status'] == 'COMPLETE' and shard['run_id'] == manifest['run_id']
                and shard['device_count'] == count and shard['worker_index'] == index
                and shard['worker_processes'] == workers and shard['owned_device_ids'] == owned
                and [d['device_id'] for d in shard['devices']] == owned
                and shard['observations'] == len(owned) * expected
                and shard['prediction_origins'] == len(owned) * (expected - 9), 'Worker shard coverage differs')
        require(type(shard['pid']) is int and shard['pid'] > 0, 'Missing process identity')
        pids.append(shard['pid']); threads.add(shard['worker_threads'])
        aggregate.update({d['device_id']: d for d in shard['devices']})
    require(len(set(pids)) == workers and len(threads) == 1 and 1 <= next(iter(threads)) <= 8,
            'Workers must be distinct processes with the same thread setting')
    require(worker['devices'] == [aggregate[str(i)] for i in range(count)], 'Aggregate worker metrics differ')
    for i, row in enumerate(assignment):
        require(row['worker_index'] == i % workers and row['worker_pid'] == pids[i % workers], 'Device assigned to wrong worker')
    intervals = {pid: [] for pid in pids}
    events = []
    for row in timings:
        pid = int(row['worker_pid']); start = int(row['start_monotonic_ns']); end = int(row['end_monotonic_ns'])
        require(pid == pids[int(row['device_id']) % workers] and 0 < start <= end
                and abs((end - start) / 1e9 - float(row['wall_seconds'])) <= 1e-6,
                'Invalid operation timing or process ownership')
        intervals[pid].append((start, end))
        events.extend(((start, 1), (end, -1)))
    for values in intervals.values():
        values.sort()
        require(all(a[1] <= b[0] for a, b in zip(values, values[1:])), 'Operations overlap inside a sequential worker')
    active = peak = 0
    for _, change in sorted(events):
        active += change; peak = max(peak, active)
    require(active == 0 and peak <= workers, 'Impossible operation overlap')
    return dict(status='COMPLETE', worker_processes=workers, worker_threads=next(iter(threads)),
                distinct_pids=pids, peak_concurrent_operations=peak,
                parallel_overlap_observed=peak > 1, ownership='EXACT')

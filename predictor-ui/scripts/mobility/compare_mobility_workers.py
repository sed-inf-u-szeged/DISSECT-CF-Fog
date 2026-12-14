"""Compare completed worker-count runs without treating run IDs or timings as outcomes."""
import argparse
import csv
import json
import math
from pathlib import Path
import re
import statistics

from audit_mobility_workers import audit_pool
from build_mobility_windows import read_json, require, write_json


def normalized(value, run_id):
    if isinstance(value, dict):
        # Every run's provenance hashes are checked by its own full audit.
        return {k: normalized(v, run_id) for k, v in value.items()
                if not k.endswith('sha256') and k not in ('predict_wall_ms', 'train_wall_seconds', 'inference_vector_ms')}
    if isinstance(value, list):
        return [normalized(v, run_id) for v in value]
    if isinstance(value, str):
        if run_id not in value:
            return value
        value = re.sub(r'mobility:\d+:' + re.escape(run_id) + ':', 'mobility:RUN:', value)
        return value.replace(run_id, 'RUN')
    return value


def load_record(path, run_id):
    if path.suffix == '.csv':
        with path.open(encoding='utf-8', newline='') as stream:
            value = list(csv.DictReader(stream))
    elif path.suffix == '.jsonl':
        value = [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines() if line]
    elif path.suffix == '.json':
        value = read_json(path)
    else:
        value = path.read_text(encoding='utf-8')
    return normalized(value, run_id)


def same(a, b, tolerance=False):
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(same(a[k], b[k], tolerance) for k in a)
    if isinstance(a, list):
        return len(a) == len(b) and all(same(x, y, tolerance) for x, y in zip(a, b))
    if a == b:
        return True
    if tolerance:
        if isinstance(a, float):
            return math.isclose(a, b, rel_tol=1e-8, abs_tol=1e-7)
        if isinstance(a, str) and any(c in a.lower() for c in '.e'):
            try:
                return math.isclose(float(a), float(b), rel_tol=1e-8, abs_tol=1e-7)
            except ValueError:
                pass
    return False


def compare_outputs(first, other):
    a, b = read_json(first / 'multi-device.json'), read_json(other / 'multi-device.json')
    require(a['device_count'] == b['device_count'], 'Cannot compare different device counts')
    require((first / 'scenario-effective.properties').read_bytes() == (other / 'scenario-effective.properties').read_bytes(),
            'Scenario settings differ between workers')
    root_files = sorted(p.name for p in first.iterdir() if p.suffix in ('.csv', '.jsonl') and p.name != 'bridge-timings.csv')
    root_files += ['drain-state.json', 'broker_orchestration_summary.json', 'node_topology.json']
    checked = 0
    for name in root_files:
        require((first / name).exists() == (other / name).exists(), 'Missing shared output: ' + name)
        if not (first / name).exists():
            continue
        require(same(load_record(first / name, a['run_id']), load_record(other / name, b['run_id'])),
                'Shared simulation result changed: ' + name)
        checked += 1
    for device in range(a['device_count']):
        child = first / 'devices' / str(device)
        names = sorted(p.name for p in child.iterdir() if p.suffix in ('.csv', '.jsonl') and p.name != 'timings.csv')
        names += ['shared-lifecycle.json', 'retry.json']
        names += sorted(p.name for p in child.glob('scheduled-request-*.json'))
        names += sorted(p.name for p in child.glob('*quality-decision.json'))
        for name in names:
            target = other / 'devices' / str(device) / name
            require(target.is_file(), 'Missing device output: ' + str(target))
            # Histories, training inputs and control choices are exact. Only
            # learned floating point forecasts/metrics permit numerical tolerance.
            numeric = name.startswith(('retry_', 'shared_', 'comparison_')) or name in ('shared-lifecycle.json', 'retry.json') or 'quality-decision' in name
            require(same(load_record(child / name, a['run_id']), load_record(target, b['run_id']), numeric),
                    'Device %d changed: %s' % (device, name))
            checked += 1
    return dict(status='PASSED', files_compared=checked, simulation='EXACT', histories='EXACT',
                lifecycle_decisions='EXACT', learned_numeric_tolerance=dict(relative=1e-8, absolute=1e-7))


def compare_batch(batch):
    state = read_json(batch / 'multi-device-batch.json')
    require(state['status'] == 'COMPLETE' and 1 in state.get('workers', [1]), 'Need a complete batch with a 1-worker reference')
    references, pairs, pools = {}, [], []
    groups = {}
    for run in state['runs']:
        count, workers = run['device_count'], run.get('worker_count', 1)
        output = batch / run['output']
        require(read_json(output / 'audit.json')['status'] == 'COMPLETE', 'Run has not passed its model audit')
        timings = []
        for child in sorted((output / 'devices').iterdir()):
            with (child / 'timings.csv').open(encoding='utf-8', newline='') as stream:
                timings.extend(csv.DictReader(stream))
        pool = audit_pool(output, read_json(output / 'multi-device.json'), read_json(output / 'multi-worker.json'), timings)
        write_json(output / 'worker-pool-audit.json', pool)
        require(workers == 1 or pool['parallel_overlap_observed'], 'No measured overlap between workers')
        pools.append(dict(output=run['output'], **pool))
        groups.setdefault((count, workers), []).append(run['performance'])
        if workers == 1 and count not in references:
            references[count] = output
    for run in state['runs']:
        reference = references.get(run['device_count'])
        require(reference is not None, 'Missing reference device count')
        output = batch / run['output']
        if output != reference:
            pairs.append(dict(device_count=run['device_count'], workers=run.get('worker_count', 1), repeat=run['repeat'],
                              output=run['output'], **compare_outputs(reference, output)))
    summaries = []
    for (count, workers), records in sorted(groups.items()):
        baseline = statistics.median(r['simulation_wall_seconds'] for r in groups[count, 1])
        seconds = statistics.median(r['simulation_wall_seconds'] for r in records)
        summaries.append(dict(device_count=count, workers=workers, repeats=len(records),
                              simulation_median_seconds=seconds, speedup=baseline / seconds,
                              audit_median_seconds=statistics.median(r['audit_wall_seconds'] for r in records),
                              peak_rss_max_mib=max(r['peak_rss_sampled_mib'] for r in records)))
    report = dict(status='COMPLETE', scope='MOBILITY_SHADOW_WORKERS', comparisons=pairs, pools=pools,
                  summaries=summaries, repeated_benchmark=all(s['repeats'] >= 3 for s in summaries),
                  timing_scope='Simulation includes worker startup/training/prediction; compilation and final model replay audit excluded',
                  energy_scope='Predictor host energy is not measured by infrastructure simulation energy')
    write_json(batch / 'worker-comparison.json', report)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('batch', type=Path)
    args = parser.parse_args()
    report = compare_batch(args.batch.resolve())
    print(json.dumps(report['summaries'], indent=2))
    print('WORKER_COMPARISON_OK')


if __name__ == '__main__':
    main()

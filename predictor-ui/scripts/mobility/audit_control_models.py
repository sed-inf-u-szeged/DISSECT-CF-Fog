"""Independently replay causal capacity-input choices and join them to executed plans."""
import csv
import json
import math
from collections import defaultdict, deque

from build_mobility_windows import require, read_json
from mobility_learning import position_errors
from mobility_comparison_models import Candidate, SLUGS
from audit_mobility_comparison import verify_replayed_positions

STEP = 60000
NEURAL = {'LSTM', 'TCN', 'GRU', 'PatchTST'}


def rows(path):
    with path.open(encoding='utf-8-sig', newline='') as stream:
        return list(csv.DictReader(stream))


def lines(path):
    with path.open(encoding='utf-8') as stream:
        for line in stream:
            yield json.loads(line)


def close(a, b):
    if isinstance(b, bool) or b is None or isinstance(b, str):
        return a == b
    if isinstance(b, (int, float)):
        return isinstance(a, (int, float)) and math.isfinite(a) and math.isclose(a, b, rel_tol=1e-8, abs_tol=1e-6)
    if isinstance(b, list):
        return isinstance(a, list) and len(a) == len(b) and all(close(x, y) for x, y in zip(a, b))
    return isinstance(a, dict) and a.keys() == b.keys() and all(close(a[k], b[k]) for k in b)


def key(p):
    return p['model'] + '@' + p['version']


def forecast(model, version, origin, now, target, value):
    return dict(model=model, version=version, origin_ms=origin, selected_at_ms=now, target_ms=target, value=value)


def prepare_control_candidates(sources, actual, horizon, maximum_speed):
    accepted, rejected = [], []
    for source in sources:
        limit = maximum_speed * 60 * 1.05 + 1
        distance = float(position_errors([source['value']], [actual])[0])
        if distance > limit:
            rejected.append(dict(candidate=source, reason='EXCEEDS_SCENARIO_TRAVEL_BOUND', limit_meters=limit))
            continue
        p = dict(source)
        if horizon != STEP:
            value = [a + horizon / STEP * (b - a) for a, b in zip(actual, p['value'])]
            if abs(value[0]) > 90 or abs(value[1]) > 180:
                rejected.append(dict(candidate=source, reason='EXTENDED_POSITION_OUTSIDE_GPS_RANGE'))
                continue
            p.update(derivation='LINEAR_DISPLACEMENT_EXTENSION', source_target_ms=p['target_ms'],
                     source_value=p['value'], value=value, target_ms=p['origin_ms'] + horizon)
        accepted.append(p)
    return accepted, rejected


def replay(path, run, subject, kind, preferred, profile, actuals, candidate_provider, final_ends,
           policy='capacity-input-v1', horizon=STEP, maximum_speed=0):
    """Recompute scores from original forecasts; never trust the saved score/choice."""
    baseline = ['HoldPosition', 'ConstantVelocity', 'IMM/Kalman'] if kind == 'POSITION' else ['LR', 'ARIMA', 'SeasonalNaive32']
    threshold, tolerance = (80 if profile == 'candidate' else 0), (.1 if profile == 'observe' else .2)
    history, pending, selected = {}, [], {}
    parsed = list(lines(path))
    require(len(parsed) == len(actuals), 'Missing control selection observations')
    for sequence, (row, (now, actual)) in enumerate(zip(parsed, sorted(actuals.items())), 1):
        allow = not final_ends or sequence < len(actuals)
        require(row['schema_version'] == 1 and row['policy'] == policy
                and row['run_id'] == run and row['subject_id'] == subject and row['kind'] == kind
                and row['sequence'] == sequence and row['at_ms'] == now and row['preferred'] == preferred
                and row['allow_forecast'] == allow and row['minimum_hits_percent'] == threshold
                and row['relative_tolerance'] == tolerance and close(row['actual'], actual), 'Control selection identity/sample differs')
        candidates = candidate_provider(now) if allow else []
        if policy == 'capacity-input-v2':
            require(row['horizon_ms'] == horizon and row['maximum_speed_m_s'] == maximum_speed
                    and close(sorted(row['source_candidates'], key=key), sorted(candidates, key=key)),
                    'Control horizon, speed bound or source forecast differs')
            rejected = []
            if kind == 'POSITION': candidates, rejected = prepare_control_candidates(candidates, actual, horizon, maximum_speed)
            require(close(sorted(row['rejected'], key=lambda p:key(p['candidate'])),
                          sorted(rejected, key=lambda p:key(p['candidate']))), 'Control rejection evidence differs')
        require(close(sorted(row['candidates'], key=key), sorted(candidates, key=key)), 'Candidate is not an issued causal forecast')
        for p in pending:
            require(p['target_ms'] >= now, 'Unmatched control evaluation target')
            if p['target_ms'] > now: continue
            error = float(position_errors([p['value']], [actual])[0]) if kind == 'POSITION' else abs(p['value'][0] - actual[0])
            history.setdefault(key(p), deque(maxlen=256 if policy == 'capacity-input-v2' else 64)).append((now, error, kind != 'POSITION' and error <= max(.1, tolerance * actual[0])))
        available = {key(p): p for p in candidates}
        require(len(available) == len(candidates), 'Duplicate candidate identity')
        common = []
        if policy == 'capacity-input-v2':
            history = {k:v for k,v in history.items() if v and v[-1][0] >= now-256*STEP}
            target_sets = [{v[0] for v in history[key(p)]} for p in candidates if key(p) in history
                           and len(history[key(p)]) >= 64 and history[key(p)][-1][0] >= now-horizon]
            common = sorted(set.intersection(*target_sets))[-64:] if target_sets else []
            require(row['common_targets_ms'] == common, 'Shared matured target window differs')
        else: history = {k: v for k, v in history.items() if k in available}
        scores = []
        for p in candidates:
            values = history.get(key(p), [])
            if policy == 'capacity-input-v2': values = [v for v in values if v[0] in common]
            if len(values) == 64 and (policy == 'capacity-input-v2' or (values[0][0] == now - 63 * STEP and values[-1][0] == now)):
                scores.append(dict(model=p['model'], version=p['version'], matched=64,
                                   rmse=math.sqrt(sum(v[1] ** 2 for v in values) / 64),
                                   mae=sum(v[1] for v in values) / 64,
                                   within_tolerance_percent=None if kind == 'POSITION' else sum(v[2] for v in values) * 100 / 64))
        def rank(s):
            return s['rmse'], s['mae'], baseline.index(s['model']) if s['model'] in baseline else len(baseline), key(s)
        bases = sorted((s for s in scores if s['model'] in baseline), key=rank)
        reference = bases[0] if bases else None
        for s in scores:
            s['eligible'] = s['model'] in baseline or bool(reference and (
                (s['rmse'] < reference['rmse'] and s['mae'] <= reference['mae']) if kind == 'POSITION'
                else s['within_tolerance_percent'] >= threshold))
        require(close(sorted(row['scores'], key=key), sorted(scores, key=key)),
                'Control selection score or qualification differs')
        chosen = None
        if not allow:
            reason = 'SAMPLING_ENDED'
        elif preferred in baseline and any(p['model'] == preferred for p in candidates):
            chosen = next(p for p in candidates if p['model'] == preferred); reason = 'PREFERRED_BASELINE'
        elif preferred != 'auto':
            ranked = sorted((s for s in scores if s['eligible'] and s['model'] == preferred), key=rank)
            if ranked: chosen = available[key(ranked[0])]
            reason = 'PREFERRED_QUALIFIED' if chosen else 'PREFERRED_NOT_QUALIFIED_OR_UNAVAILABLE'
        else:
            ranked = sorted((s for s in scores if s['eligible']), key=rank)
            if ranked: chosen = available[key(ranked[0])]
            reason = 'BEST_MATURED_COMMON_WINDOW' if chosen else 'BASELINE_WARMUP'
        if chosen is None and allow:
            if reference: chosen = available[key(reference)]
            else: chosen = next((p for b in baseline for p in candidates if p['model'] == b), None)
        require(close(row['selected'], chosen) and row['reason'] == reason, 'Control model choice/fallback differs')
        selected[now] = (chosen, reason)
        pending = [p for p in pending if p['target_ms'] > now] + candidates
    return selected


def mobility_candidates(child, tf):
    samples = rows(child / 'mobility_samples.csv')
    actuals = {int(s['time_ms']): [float(s['latitude_deg']), float(s['longitude_deg'])] for s in samples}
    times = sorted(actuals); result = defaultdict(list)
    for i, now in enumerate(times[:-1]):
        if i < 8: continue
        current, previous = actuals[now], actuals[times[i - 1]]
        result[now].append(forecast('HoldPosition', '', now, now, now + STEP, current))
        cv = [2 * a - b for a, b in zip(current, previous)]
        if abs(cv[0]) <= 90 and abs(cv[1]) <= 180:
            result[now].append(forecast('ConstantVelocity', '', now, now, now + STEP, cv))
    for e in lines(child / 'shared_lifecycle_events.jsonl'):
        if e['event'] == 'FORECAST':
            p = next(p for p in e['predictions'] if p['model'] == 'LSTM'); now = e['sim_time_ms']
            result[now].append(forecast('LSTM', e['model_version'], now, now, e['target_ms'], [p['latitude_deg'], p['longitude_deg']]))
    marker = child / 'comparison.json'
    if marker.exists():
        summary = read_json(marker)
        require(summary.get('capacity_inputs') is True and summary.get('retained_control_versions') == 2,
                'Comparison control-candidate recording is missing')
        records = rows(child / 'control_candidate_predictions.csv')
        inputs = {w['origin_ms']: w for w in lines(child / 'online_inputs.jsonl')}
        grouped = defaultdict(list)
        for p in records: grouped[(p['model'], p['model_version'])].append(p)
        expected = set()
        versions = defaultdict(list)
        for v in summary['versions']: versions[v['model']].append(v)
        for method, entries in versions.items():
            entries.sort(key=lambda v: v['training_cutoff_sim_ms'])
            for now in times[:-1]:
                ready = [v for v in entries if v['training_cutoff_sim_ms'] <= now]
                for v in ready[-(1 if method == 'IMM/Kalman' else 2):]: expected.add((method, v['model_version'], now))
        require(len(records) == len(expected) and {(p['model'], p['model_version'], int(p['origin_ms'])) for p in records} == expected,
                'Retained control model coverage differs')
        for (method, version), values in grouped.items():
            model = Candidate.load(tf, child / 'comparison-models' / SLUGS[method] / version)
            windows = [inputs[int(p['origin_ms'])] for p in values]
            saved = [[float(p['predicted_latitude_deg']), float(p['predicted_longitude_deg'])] for p in values]
            verify_replayed_positions(model, windows, saved)
            for p, value in zip(values, saved):
                now = int(p['origin_ms'])
                require(p['run_id'] == model.metadata['run_id'] and p['device_id'] == model.metadata['device_id']
                        and int(p['target_ms']) == now + STEP, 'Retained model identity differs')
                if method != 'XGBoost': result[now].append(forecast(method, version, now, now, now + STEP, value))
    # Java's candidates follow current-family order then retained-family order.
    # Canonicalize ordering at the replay boundary; scores are compared by identity.
    return actuals, result


def audit(output, tf, mobility, workload, profile):
    run = output.name; selections = {}; total = 0
    manifest = read_json(output / 'multi-device.json')
    policy = manifest.get('control_input_policy', 'capacity-input-v1')
    require(policy in ('capacity-input-v1','capacity-input-v2'), 'Unknown control selection policy')
    horizon = manifest.get('control_horizon_ms', STEP) if policy == 'capacity-input-v2' else STEP
    require(STEP <= horizon <= 64 * STEP and horizon % STEP == 0, 'Invalid control horizon')
    if policy == 'capacity-input-v2' and manifest.get('capacity_control'):
        settings = dict(line.split('=',1) for line in (output/'capacity-control.properties').read_text().splitlines()
                        if '=' in line and not line.lstrip().startswith('#'))
        require(horizon == int(settings['forecast_horizon_ms']), 'Control horizon differs from executed settings')
    devices = {d['device_id']:d for d in manifest['devices']}
    for child in sorted((output / 'devices').iterdir()):
        if not child.is_dir(): continue
        if mobility == 'legacy':
            require(not (child / 'control-model-selection.jsonl').exists(), 'Unexpected control selection')
            continue
        actuals, candidates = mobility_candidates(child, tf)
        selections['POSITION', child.name] = replay(child / 'control-model-selection.jsonl', run, child.name,
            'POSITION', mobility, 'candidate', actuals, lambda t: candidates.get(t, []), True,
            policy, horizon, devices[child.name]['control_maximum_speed_m_s'] if policy == 'capacity-input-v2' else 0)
    if workload != 'legacy':
        samples = defaultdict(dict)
        for row in rows(output / 'node_load_samples.csv'):
            samples[row['node_id']][int(row['time_ms'])] = [float(row['waiting_assignment_bytes'])]
        issued = defaultdict(lambda: defaultdict(list))
        for name in ['node_load_baseline_predictions.csv', 'node_load_model_predictions.csv']:
            for p in rows(output / name): issued[p['node_id']][int(p['target_ms'])].append(p)
        for node, actuals in samples.items():
            def candidates(now, node=node):
                latest = {}
                for p in issued[node].get(now + horizon, []):
                    origin = int(p['origin_ms']); k = p['model'] + '@' + p['version']
                    if origin <= now and (k not in latest or int(latest[k]['origin_ms']) < origin): latest[k] = p
                return [forecast(p['model'], p['version'], int(p['origin_ms']), now, now + horizon, [float(p['predicted_bytes'])]) for p in latest.values()]
            selections['QUEUED_BYTES', node] = replay(output / 'control-load-inputs' / (node + '.jsonl'), run, node,
                'QUEUED_BYTES', workload, profile, actuals, candidates, False, policy, horizon)
    # A recorded choice must be the exact forecast consumed by the capacity plan.
    for plan in lines(output / 'capacity-control-trace.jsonl'):
        if plan['type'] != 'PLAN': continue
        all_inputs = [n['workload_forecast'] for n in plan['nodes']] + [m['forecast'] for m in plan['mobility']]
        for f in all_inputs:
            records = selections.get((f['kind'], f['subject_id']))
            if records is None or f['status'] != 'AVAILABLE': continue
            source = f['source_time_ms']; p = f['prediction']; chosen, reason = records[source]
            value = [p['queued_bytes']] if f['kind'] == 'QUEUED_BYTES' else [p['predicted_position']['latitude'], p['predicted_position']['longitude']]
            consumed = forecast(p['model'], p['model_version'], p['origin_ms'], p['selected_at_ms'], p['target_ms'], value)
            if p.get('derivation'):
                original = p['source_predicted_position']
                consumed.update(derivation=p['derivation'], source_target_ms=p['source_target_ms'],
                                source_value=[original['latitude'], original['longitude']])
            require(close(chosen, consumed)
                    and f.get('selection_reason') == reason
                    and f.get('control_preference') == (mobility if f['kind'] == 'POSITION' else workload), 'Capacity consumed a different model')
            total += 1
    return dict(status='PASSED', mobility=mobility, workload=workload, checked_control_inputs=total,
                subjects=len(selections), selection_rows=sum(len(v) for v in selections.values()),
                policy=policy, control_horizon_ms=horizon, frozen_models_replayed=True)

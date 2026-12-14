"""Export complete, same-target load comparisons and actual handovers without retraining.

Reads an already audited result. Writes a new sibling review folder, never edits the run.
Partial final forecasts are explicitly excluded from the full-window comparison.
"""
import argparse
import csv
import hashlib
import json
import math
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
import statistics
import sys
import uuid
import zipfile

from audit_device_demand import audit as audit_demand, properties
from audit_joint_handover import inspect_run


def read(path):
    return json.loads(Path(path).read_text(encoding='utf-8-sig'))


def rows(path):
    with Path(path).open(encoding='utf-8-sig', newline='') as stream:
        return list(csv.DictReader(stream))


def score(pairs, relative=.2, absolute=.1):
    errors = [abs(p - a) for p, a in pairs]
    return dict(matched=len(errors), within_tolerance_percent=100 * sum(
        e <= max(absolute, relative * abs(a)) for e, (_, a) in zip(errors, pairs)) / len(errors),
        mae_bytes=statistics.mean(errors), rmse_bytes=math.sqrt(statistics.mean(e * e for e in errors)))


def load_blocks(output):
    """Independently join issued vectors and measured targets; compare all enabled methods."""
    summary = read(output / 'node_load_model_summary.json')
    baselines = read(output / 'node_load_baseline_summary.json')['models']
    methods = baselines + summary['models']
    samples = {}
    node_samples = defaultdict(list)
    for r in rows(output / 'node_load_samples.csv'):
        if r['run_id'] != output.name:
            raise ValueError('Mixed sample run IDs')
        key = r['node_id'], int(r['sample_index'])
        if key in samples:
            raise ValueError('Duplicate node sample')
        samples[key] = float(r['waiting_assignment_bytes'])
        node_samples[key[0]].append(r)
    predictions = {}
    blocks = defaultdict(dict)
    for prefix in ('baseline', 'model'):
        for r in rows(output / ('node_load_%s_predictions.csv' % prefix)):
            key = r['node_id'], r['model'], r['version'], int(r['origin_index']), int(r['target_index'])
            value = float(r['predicted_bytes'])
            if (r['run_id'] != output.name or key[1] not in methods or key in predictions
                    or not math.isfinite(value) or value < 0 or not 1 <= key[-1]-key[-2] <= 64):
                raise ValueError('Invalid or duplicated issued load forecast')
            predictions[key] = value
        for r in rows(output / ('node_load_%s_evaluations.csv' % prefix)):
            node, method, version = r['node_id'], r['model'], r['version']
            origin, target = int(r['origin_index']), int(r['target_index'])
            key = node, method, version, origin, target
            actual, predicted = float(r['actual_bytes']), float(r['predicted_bytes'])
            if (r['run_id'] != output.name or predictions.get(key) != predicted
                    or samples.get((node, target)) != actual or not math.isfinite(actual)):
                raise ValueError('Evaluation does not match an issued forecast and a real sample')
            block = blocks[node, method, version, origin]
            if target in block:
                raise ValueError('Duplicate evaluation target')
            block[target] = predicted, actual
    expected = {k for k in predictions if (k[0], k[-1]) in samples}
    evaluated = {(*k, t) for k, b in blocks.items() for t in b}
    if expected != evaluated:
        raise ValueError('A measured forecast target has no unique evaluation')
    complete = defaultdict(dict)
    partial = []
    for (node, method, version, origin), block in blocks.items():
        if set(block) == set(range(origin + 1, origin + 65)):
            if method in complete[node, origin]:
                raise ValueError('Multiple versions for the same model/issue time')
            complete[node, origin][method] = (version, [block[t] for t in range(origin+1, origin+65)])
        else:
            partial.append(dict(node=node, model=method, version=version, issue_min=origin,
                                observed_targets=len(block), expected_targets=64))
    table = []
    policy = summary['quality_policy']
    relative, absolute = policy['relative_tolerance'], policy['absolute_tolerance_bytes']
    for (node, origin), by_model in sorted(complete.items()):
        if set(by_model) != set(methods):
            continue
        for method in methods:
            version, pairs = by_model[method]
            table.append(dict(node=node, issue_min=origin, first_target_min=origin+1,
                              last_target_min=origin+64, model=method, version=version,
                              **score(pairs, relative, absolute)))
    stats = [dict(node=node, samples=len(v), max_queue_bytes=max(float(r['waiting_assignment_bytes']) for r in v),
                  mean_queue_bytes=statistics.mean(float(r['waiting_assignment_bytes']) for r in v),
                  max_running_tasks=max(int(r['running_tasks']) for r in v),
                  max_connected_devices=max(int(r['connected_devices']) for r in v),
                  last_sample_min=int(v[-1]['time_ms'])/60000,
                  last_sample_queue_bytes=float(v[-1]['waiting_assignment_bytes']))
             for node,v in sorted(node_samples.items())]
    return dict(profile=summary['profile'], quality_policy=policy, methods=methods,
                complete_shared_blocks=table, incomplete_blocks=partial, sampled_node_statistics=stats)


def latest_ui(root):
    candidates = sorted((root/'simulator/sim_res/mobility-ui').glob('*/config.json'),
                        key=lambda p:(p.stat().st_mtime_ns, str(p)), reverse=True)
    if not candidates:
        raise ValueError('No UI run found; use --output with the reviewed result directory')
    state=read(candidates[0].parent/'progress.json')
    if state.get('stage') != 'COMPLETE' or not state.get('output'):
        raise ValueError('Latest UI run is not COMPLETE. For a recovered P03 run use --output with its mobility-reaudit path.')
    return Path(state['output']).resolve()


def csv_write(path, data):
    if not data:
        path.write_text('', encoding='utf-8'); return
    with path.open('w',encoding='utf-8-sig',newline='') as stream:
        writer=csv.DictWriter(stream,fieldnames=list(data[0]));writer.writeheader();writer.writerows(data)


def review(output):
    output=Path(output).resolve()
    trace=inspect_run(output)  # Requires existing successful model/accounting audit.
    report=dict(schema_version=1, status='REVIEW_EXPORTED', source_result=str(output),
                run_id=output.name, configuration=properties(output/'scenario-effective.properties'),
                demand=audit_demand(output), mobility=trace, load=load_blocks(output),
                scope='Read-only metric reconstruction; uses existing saved-model audit, does not rerun models.',
                resource_control=False, offload_control=False)
    if (output/'broker_orchestration_summary.json').is_file():
        report['broker']=read(output/'broker_orchestration_summary.json')
    report['final_drain']=read(output/'drain-state.json')
    parent=output.parent/'experiment-reviews'
    target=parent/(datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')+'-'+uuid.uuid4().hex[:8])
    target.mkdir(parents=True,exist_ok=False)
    (target/'review.json').write_text(json.dumps(report,indent=2,allow_nan=False)+'\n',encoding='utf-8')
    csv_write(target/'complete_shared_load_windows.csv',report['load']['complete_shared_blocks'])
    csv_write(target/'incomplete_load_windows.csv',report['load']['incomplete_blocks'])
    csv_write(target/'node_statistics.csv',report['load']['sampled_node_statistics'])
    csv_write(target/'connection_changes.csv',trace['events'])
    lines=['# Load experiment review', '', 'Run: '+output.name,
           'Workload: '+report['demand']['workload'],
           'Demand reconstruction and byte conservation: PASSED',
           'Observed node handovers: '+str(len(trace['events'])),
           'Only complete 64-target blocks shared by all enabled models are compared.',
           'Debug 0% is a workflow gate, not proof of prediction quality.',
           'Queued bytes are not CPU utilisation or the number of runnable tasks.',
           'Resource allocation/offloading remain reactive; this report claims no energy benefit.', '']
    full=report['load']['complete_shared_blocks']
    for node in ('Sopron_fog2','Szombathely_fog2'):
        block=[r for r in full if r['node']==node]
        lines += ['## '+node,'']
        if not block:
            lines += ['No complete common block. See incomplete_load_windows.csv.',''];continue
        origin=max(r['issue_min'] for r in block)
        lines += ['Latest complete common issue: %.2f min; targets %.2f–%.2f min.'%(origin,origin+1,origin+64),'',
                  '| Model | Within tolerance % | MAE (B) | RMSE (B) |',
                  '|---|---:|---:|---:|']
        lines += ['| %s | %.2f | %.2f | %.2f |'%(r['model'],r['within_tolerance_percent'],r['mae_bytes'],r['rmse_bytes'])
                  for r in block if r['issue_min']==origin]
        lines += ['']
    (target/'README.md').write_text('\n'.join(lines)+'\n',encoding='utf-8')
    # Small review bundle: metrics and evidence only; no learned weights or copied source tree.
    evidence=['scenario-effective.properties','run.properties','multi-device.json','audit.json',
              'node_load_model_audit.json','node_load_model_summary.json','node_load_baseline_summary.json',
              'node_load_samples.csv','node_load_baseline_predictions.csv','node_load_baseline_evaluations.csv',
              'node_load_model_predictions.csv','node_load_model_evaluations.csv',
              'device_demand_schedule.csv','broker_orchestration_summary.json','drain-state.json']
    evidence += ['devices/%s/mobility_samples.csv'%d['device_id'] for d in trace['devices']]
    hashes={name:hashlib.sha256((output/name).read_bytes()).hexdigest() for name in evidence if (output/name).is_file()}
    (target/'evidence_sha256.json').write_text(json.dumps(hashes,indent=2)+'\n',encoding='utf-8')
    bundle=target/'Load_Experiment_Review.zip'
    with zipfile.ZipFile(bundle,'x',zipfile.ZIP_DEFLATED) as archive:
        for file in sorted(target.iterdir()):
            if file!=bundle: archive.write(file,file.name)
        for name in hashes: archive.write(output/name,'evidence/'+name)
    return bundle


def main(argv=None):
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project-root',type=Path,default=Path(__file__).resolve().parents[3])
    selection=parser.add_mutually_exclusive_group(required=True)
    selection.add_argument('--latest-ui',action='store_true')
    selection.add_argument('--output',type=Path)
    args=parser.parse_args(argv)
    try:
        result=latest_ui(args.project_root.resolve()) if args.latest_ui else args.output
        bundle=review(result)
        print('LOAD_EXPERIMENT_REVIEW_OK\nReview bundle: '+str(bundle))
        return 0
    except (OSError, ValueError, KeyError, TypeError) as error:
        print('LOAD_EXPERIMENT_REVIEW_FAILED: '+str(error),file=sys.stderr);return 1


if __name__=='__main__':
    raise SystemExit(main())

"""Reproducible P01 cross-city worker comparison; never modifies old runs."""
import argparse
import json
from pathlib import Path
import zipfile

from compare_mobility_workers import compare_batch
from run_mobility_multi import main as run

SCENARIO = """scenario_name=p01-cross-city
seed=42
mobility_strategy=nomadic
start_latitude_deg=47.73
start_longitude_deg=18.27
infrastructure=hungary-cities
broker_policy=cv-prewarm
device_workload=constant
city_placement=distributed
city_coverage_km=30
city_trip=sopron-szombathely-return
city_trip_speed_m_s=15
speed_m_s=4.1
route_repeats=true
waypoints_m=0,0;1600,0;1600,600;0,0
"""


def summary_bundle(batch):
    """A small review package; original models and histories remain in their run folders."""
    state = json.loads((batch / 'multi-device-batch.json').read_text(encoding='utf-8'))
    files = [batch / name for name in ('multi-device-batch.json', 'scaling.csv', 'worker-comparison.json',
                                      'source-sha256.json', 'runtime-sha256.json')]
    for run in state['runs']:
        output = batch / run['output']
        files += [output / name for name in ('multi-device.json', 'multi-worker.json', 'worker-pool.json',
                   'worker-pool-audit.json', 'audit.json', 'node_load_model_audit.json',
                   'broker_orchestration_summary.json', 'broker_orchestration_audit.json',
                   'drain-state.json', 'scenario-effective.properties', 'node_topology.json', 'ui-validation.log')]
    target = batch / 'P01_Worker_Results.zip'
    with zipfile.ZipFile(target, 'x', zipfile.ZIP_DEFLATED) as archive:
        for file in files:
            if file.is_file():
                archive.write(file, file.relative_to(batch).as_posix())
    return target


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project-root', type=Path, default=Path(__file__).resolve().parents[3])
    parser.add_argument('--devices', type=int, nargs='+', default=[15, 100])
    parser.add_argument('--workers', type=int, nargs='+', choices=(1, 2, 4), default=[1, 2, 4])
    parser.add_argument('--repeats', type=int, default=3)
    parser.add_argument('--minutes', type=int, default=120)
    parser.add_argument('--worker-threads', type=int, default=1)
    parser.add_argument('--comparison-models', nargs='*', choices=('IMM/Kalman', 'XGBoost', 'TCN'), default=[])
    parser.add_argument('--java', default='java')
    parser.add_argument('--node', default='node')
    args = parser.parse_args(argv)
    if 1 not in args.workers:
        parser.error('Include 1 worker as the reference')
    result = {}
    def progress(stage, **details):
        if 'batch' in details:
            result['batch'] = Path(details['batch'])
    command = ['--project-root', str(args.project_root), '--devices', *map(str, args.devices),
               '--workers', *map(str, args.workers), '--repeats', str(args.repeats),
               '--minutes', str(args.minutes), '--drain-minutes', '1440', '--strategy', 'nomadic',
               '--worker-threads', str(args.worker_threads), '--java', args.java, '--node', args.node,
               '--comparison-models', *args.comparison_models]
    print('P01: constant workload, 30 km coverage, CV prewarm, seed 42; per-device LSTM lifecycle always enabled.', flush=True)
    code = run(command, scenario_override=SCENARIO, progress=progress)
    if code:
        return code
    try:
        report = compare_batch(result['batch'])
    except Exception as error:
        print('WORKER_COMPARISON_FAILED: ' + str(error), flush=True)
        return 1
    print(json.dumps(report['summaries'], indent=2), flush=True)
    print('WORKER_COMPARISON_OK', flush=True)
    print('Report: ' + str(result['batch'] / 'worker-comparison.json'), flush=True)
    print('Review bundle: ' + str(summary_bundle(result['batch'])), flush=True)
    if not report['repeated_benchmark']:
        print('Single-run validation only. Use --repeats 3 before choosing the fastest worker setting.', flush=True)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())

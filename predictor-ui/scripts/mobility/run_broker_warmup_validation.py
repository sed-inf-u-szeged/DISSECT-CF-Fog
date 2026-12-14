"""Paired 15-device CV prewarm study. Keeps the reactive baseline and all original model audits."""
import argparse
import csv
from datetime import datetime, timezone
import json
from pathlib import Path
import sys
import uuid

from audit_broker_warmup import audit, compare
from audit_joint_handover import require, read_json
from run_joint_validation import preflight, run_case, source_hashes, write_json
from run_mobility_ui import validate_config


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project-root', type=Path, default=Path(__file__).resolve().parents[3])
    parser.add_argument('--seeds', nargs='+', type=int, default=[42, 43, 44])
    args = parser.parse_args(argv)
    root = args.project_root.resolve()
    folder = report = None
    try:
        require(len(args.seeds) == len(set(args.seeds)) and 1 <= len(args.seeds) <= 10
                and all(0 <= s <= 2147483647 for s in args.seeds), 'Use 1-10 distinct nonnegative seeds')
        preflight(root)
        hashes = source_hashes(root)
        stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-' + uuid.uuid4().hex[:10]
        folder = root/'simulator/sim_res/broker-warmup'/stamp
        folder.mkdir(parents=True)
        report = dict(schema_version=1, stage='broker-warmup', status='RUNNING', seeds=args.seeds,
                      source_sha256=hashes, cases=[], pairs=[], started_at_utc=datetime.now(timezone.utc).isoformat(),
                      design='15 devices; 120 minutes; travelling scene; only broker readiness policy varies',
                      connection_policy='Reactive StableConnection', offloading='Reactive Pliant',
                      latency_scope='Data generation complete to upload complete; excludes downstream task processing')
        path = folder/'broker-warmup-report.json'
        write_json(path, report)
        print('Review folder: '+str(folder), flush=True)
        for seed in args.seeds:
            seed_folder = folder/('seed-%d'%seed); seed_folder.mkdir()
            outputs = {}
            for policy in ('reactive','cv-prewarm'):
                cfg = read_json(root/'predictor-ui/configs/mobility/w07f-handover-return.json')
                cfg.update(seed=seed, brokerPolicy=policy)
                cfg = validate_config(cfg)
                record = dict(seed=seed, label=policy, status='PREPARING', session=str(seed_folder/policy))
                report['cases'].append(record); write_json(path, report)
                try:
                    output = run_case(root, seed_folder, policy, cfg, record)
                    record['orchestration_audit'] = audit(output)
                    write_json(output/'broker_orchestration_audit.json', record['orchestration_audit'])
                    outputs[policy] = output
                except BaseException:
                    record['status'] = 'FAILED'
                    raise
                write_json(path, report)
            pair = compare(outputs['reactive'], outputs['cv-prewarm'])
            report['pairs'].append(pair); write_json(path, report)
            print('PAIR PASSED seed=%d gap_ms=%s energy_delta_J=%.9f' %
                  (seed, pair['disconnected_ms'], pair['energy_delta_joules']), flush=True)
        require(source_hashes(root) == hashes, 'Source changed during the study')
        report.update(status='COMPLETE', finished_at_utc=datetime.now(timezone.utc).isoformat())
        write_json(path, report)
        with (folder/'comparison.csv').open('w',encoding='utf-8-sig',newline='') as stream:
            writer=csv.DictWriter(stream,fieldnames=['seed','policy','disconnected_ms','upload_mean_ms','upload_p95_ms','upload_max_ms','energy_joules'])
            writer.writeheader()
            for pair in report['pairs']:
                for policy in ('reactive','cv-prewarm'):
                    writer.writerow(dict(seed=pair['seed'],policy=policy,**{k:pair[k][policy] for k in writer.fieldnames[2:]}))
        print('BROKER_WARMUP_VALIDATION_OK\nReport: '+str(path), flush=True)
        return 0
    except BaseException as error:
        if report is not None:
            report.update(status='CANCELLED' if isinstance(error,KeyboardInterrupt) else 'FAILED',
                          error=str(error), finished_at_utc=datetime.now(timezone.utc).isoformat())
            write_json(folder/'broker-warmup-report.json',report)
        print('BROKER_WARMUP_VALIDATION_FAILED: '+str(error),file=sys.stderr)
        return 130 if isinstance(error,KeyboardInterrupt) else 1


if __name__ == '__main__':
    raise SystemExit(main())

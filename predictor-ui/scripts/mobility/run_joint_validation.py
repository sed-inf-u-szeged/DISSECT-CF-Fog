"""Staged, reproducible city handover and 100-device validation.

Each case uses the existing audited runner in its own process. The default
stage runs only the 15-device paired pilot. Larger stages require its saved,
unchanged evidence; they never start automatically after a smaller test.
"""
import argparse
from datetime import datetime, timezone
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import uuid
import zipfile

from audit_joint_handover import compare, digest, inspect_run, read_json, require, verify_evidence, write_tables
from run_mobility_ui import validate_config

STAGES = {
    'handover': [('control', 'w07f-handover-control.json'), ('travelling', 'w07f-handover-return.json')],
    'scale100': [('scale100', 'w07f-scale-100.json')],
    'full100': [('full100', 'w07f-full-100.json')],
}


def now():
    return datetime.now(timezone.utc).isoformat()


def write_json(path, value):
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, allow_nan=False, indent=2) + '\n', encoding='utf-8')
    os.replace(temporary, path)


def source_hashes(root):
    from run_mobility_batch import SOURCES
    paths = [root / rel for rel in SOURCES]
    scripts = root / 'predictor-ui/scripts'
    paths += sorted((scripts / 'mobility').glob('*.py'))
    for name in ('predictor_models', 'app_utils'):
        paths += sorted((scripts / name).rglob('*.py'))
    paths += [scripts / name for name in ('model_registry.py', 'error_metrics.py')]
    paths += sorted((root / 'predictor-ui/configs/mobility').glob('w07f-*.json'))
    paths += [root / 'predictor-ui/ui' / name for name in (
        'check-mobility-results.js', 'mobility-results.js', 'mobility-baseline-results.js',
        'mobility-learning-results.js', 'mobility-multi-results.js', 'mobility-comparison-results.js', 'node-load-results.js', 'task-byte-results.js')]
    return {p.relative_to(root).as_posix(): digest(p) for p in sorted(set(paths))}


def configs_for(root, stage, seed):
    configs = []
    for label, filename in STAGES[stage]:
        value = read_json(root / 'predictor-ui/configs/mobility' / filename)
        value['seed'] = seed
        configs.append((label, validate_config(value)))
    return configs


def previous_stage(path, stage, hashes):
    if stage == 'handover':
        require(path is None, 'The handover pilot does not take --previous-report')
        return None
    require(path is not None, 'This stage needs --previous-report from the preceding completed stage')
    prior = read_json(path)
    expected = 'handover' if stage == 'scale100' else 'scale100'
    require(prior.get('schema_version') == 1 and prior.get('stage') == expected and prior.get('status') == 'COMPLETE',
            'The preceding ' + expected + ' stage has not passed')
    require(prior.get('source_sha256') == hashes, 'Source changed since the preceding stage; rerun validation with the same source')
    if expected == 'handover':
        check = prior.get('handover', {})
        require(check.get('status') == 'PASSED', 'The preceding report has no successful handover comparison')
        for label in ('control', 'travelling'):
            verify_evidence(check[label])
    else:
        cases = prior.get('cases', [])
        require(len(cases) == 1 and cases[0].get('inspection', {}).get('device_count') == 100,
                'The scale stage did not validate 100 devices')
        verify_evidence(cases[0]['inspection'])
    return dict(path=str(Path(path).resolve()), sha256=digest(path), stage=expected)


def preflight(root):
    require(shutil.which('java') and shutil.which('node'), 'Java JDK and Node.js must be on PATH')
    require((root / 'simulator/target/classes').is_dir()
            and (root / 'simulator/target/dissect-cf-fog-1.0.0-SNAPSHOT-jar-with-dependencies.jar').is_file(),
            'Simulator build missing. Use the project that already launches MobilityPredictorUi, or build simulator/pom.xml first.')
    missing = [m for m in ('tensorflow', 'numpy', 'pandas', 'sklearn', 'scipy', 'statsmodels', 'psutil')
               if importlib.util.find_spec(m) is None]
    require(not missing, 'Use the existing dissect-fog environment; missing dependencies: ' + ', '.join(missing))


def stop_tree(process):
    import psutil
    try:
        parent = psutil.Process(process.pid)
        children = parent.children(recursive=True)
        for child in reversed(children):
            try:
                child.kill()
            except psutil.Error:
                pass
        parent.kill()
        psutil.wait_procs(children + [parent], timeout=5)
    except psutil.Error:
        pass


def run_case(root, folder, label, config, record):
    session = folder / label
    session.mkdir()
    config_path = session / 'input-config.json'
    write_json(config_path, config)
    record.update(label=label, config=config, session=str(session), status='RUNNING', started_at_utc=now())
    command = [sys.executable, str(root / 'predictor-ui/scripts/mobility/run_mobility_ui.py'),
               '--project-root', str(root), '--config', str(config_path), '--session', str(session)]
    write_json(session / 'command.json', command)
    print('[%s] %d devices, %d simulated minutes. Mobility LSTM remains enabled.' %
          (label, config['devices'], config['minutes']), flush=True)
    started, last_print, previous = time.monotonic(), 0, None
    with (session / 'launcher.log').open('w', encoding='utf-8') as stream:
        process = subprocess.Popen(command, cwd=str(root), stdout=stream, stderr=subprocess.STDOUT)
        try:
            while process.poll() is None:
                progress = {}
                try:
                    progress = read_json(session / 'progress.json')
                except (OSError, ValueError):
                    pass
                state = progress.get('stage', 'PREPARING')
                elapsed = time.monotonic() - started
                if state != previous or elapsed - last_print >= 30:
                    print('  %s: %s | %.0f s elapsed | log: %s' %
                          (label, state, elapsed, session / 'runner.log'), flush=True)
                    previous, last_print = state, elapsed
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass
        except BaseException:
            stop_tree(process)
            raise
    progress = read_json(session / 'progress.json') if (session / 'progress.json').exists() else {}
    require(process.returncode == 0 and progress.get('stage') == 'COMPLETE',
            '%s failed. %s Read %s' % (label, progress.get('error', ''), session / 'runner.log'))
    output = Path(progress['output']).resolve()
    require(output.is_relative_to(root / 'simulator/sim_res'), 'Unexpected result directory')
    batch_path = Path(progress['batch']) / 'multi-device-batch.json'
    batch = read_json(batch_path)
    require(batch['status'] == 'COMPLETE' and len(batch['runs']) == 1, 'The audited runner did not complete exactly one case')
    performance = batch['runs'][0]['performance']
    record.update(status='COMPLETE', finished_at_utc=now(), wall_seconds_including_audit=time.monotonic() - started,
                  output=str(output), batch_report=str(batch_path), performance=performance, inspection=inspect_run(output))
    print('  PASSED. Open mobility results: ' + str(output), flush=True)
    return output


def write_review(folder, report):
    lines = ['# Joint validation', '', 'Stage: ' + report['stage'], 'Status: ' + report['status'], '',
             'A case marked COMPLETE passed the existing simulation, byte-accounting, saved-model and UI-data audits.',
             'The UI-data audit checks result loading; visual responsiveness still needs inspection on the user computer.', '']
    if report.get('error'):
        lines += ['Error: ' + report['error'], '']
    for case in report['cases']:
        lines += ['## ' + case['label'], '', 'Status: ' + case['status']]
        if 'output' in case:
            lines += ['Open mobility results: `' + case['output'] + '`',
                      'Runner wall seconds including audit: %.2f' % case['wall_seconds_including_audit'],
                      'Performance: `' + json.dumps(case['performance'], ensure_ascii=False) + '`']
        lines += ['']
    if 'handover' in report:
        lines += ['Traveller devices: 0 and 9. Other 13 devices remain local.',
                  'Compare receiving-node upload arrivals at simulation minutes 45–55.',
                  'A queue need not grow when arrivals grow. Offloading and completed work are recorded separately.',
                  '120 minutes is a connectivity/scale test, not a load-model accuracy experiment.',
                  'A known route is given only to the simulator. Predictors see past observations only.', '']
    if report['stage'] == 'full100':
        lines += ['480 minutes covers the initial load forecast and an eligible second training round.',
                  'This stage demonstrates execution and audit completion; it does not certify accuracy or all lifecycle transitions.']
    (folder / 'review.md').write_text('\n'.join(lines) + '\n', encoding='utf-8')
    # Only review material is copied; model files and full results remain in their original folders.
    include = [p for p in folder.iterdir() if p.is_file() and p.suffix in ('.json', '.csv', '.md')]
    for case in report['cases']:
        session = Path(case['session'])
        include += [session / name for name in ('input-config.json', 'progress.json', 'launcher.log') if (session / name).is_file()]
        for name in ('runner.log',):
            source = session / name
            if source.is_file():
                from collections import deque
                with source.open(encoding='utf-8', errors='replace') as stream:
                    tail = ''.join(deque(stream, maxlen=150))
                target = session / (name + '.tail.txt'); target.write_text(tail, encoding='utf-8'); include.append(target)
        if case.get('output'):
            result = Path(case['output'])
            for name in ('multi-device.json', 'run.properties', 'audit.json', 'node_load_model_audit.json'):
                if (result / name).is_file():
                    target = session / name
                    shutil.copy2(result / name, target); include.append(target)
    with zipfile.ZipFile(folder / 'review.zip', 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        for path in include:
            archive.write(path, path.relative_to(folder).as_posix())


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project-root', type=Path, default=Path(__file__).resolve().parents[3])
    parser.add_argument('--stage', choices=tuple(STAGES), default='handover')
    parser.add_argument('--seed', type=int, default=42)
    parser.add_argument('--previous-report', type=Path)
    parser.add_argument('--check-only', action='store_true', help='Validate configurations and preceding evidence; do not run simulation')
    args = parser.parse_args(argv)
    folder = report = None
    try:
        root = args.project_root.resolve()
        configs = configs_for(root, args.stage, args.seed)
        hashes = source_hashes(root)
        parent = previous_stage(args.previous_report, args.stage, hashes)
        if args.check_only:
            print('JOINT_VALIDATION_CONFIG_OK (configuration only; no simulator/model execution)')
            for label, config in configs:
                print('%s: devices=%d, minutes=%d, trip=%s, workload=%s, loadModels=%s' %
                      (label, config['devices'], config['minutes'], config['cityTrip'], config['deviceWorkload'], config['loadModels']))
            return 0
        preflight(root)
        folder = root / 'simulator/sim_res/joint-validation' / (datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-' + uuid.uuid4().hex[:10])
        folder.mkdir(parents=True)
        report = dict(schema_version=1, stage=args.stage, seed=args.seed, status='RUNNING', started_at_utc=now(),
                      source_sha256=hashes, preceding_stage=parent, cases=[], prediction_control=False)
        report_path = folder / 'joint-validation-report.json'
        write_json(report_path, report)
        outputs = {}
        print('Review folder: ' + str(folder), flush=True)
        for label, config in configs:
            record = dict(label=label, session=str(folder / label), status='PREPARING')
            report['cases'].append(record); write_json(report_path, report)
            try:
                outputs[label] = run_case(root, folder, label, config, record)
            except BaseException:
                record['status'] = 'FAILED'
                raise
            write_json(report_path, report)
        if args.stage == 'handover':
            report['handover'] = compare(outputs['control'], outputs['travelling'])
            write_tables(report['handover'], folder)
        else:
            inspection = report['cases'][0]['inspection']
            require(inspection['device_count'] == 100 and inspection['duration_ms'] == configs[0][1]['minutes'] * 60000,
                    'Unexpected scale or duration')
        require(source_hashes(root) == hashes, 'Project source changed during validation')
        report.update(status='COMPLETE', finished_at_utc=now())
        write_json(report_path, report)
        write_review(folder, report)
        print('JOINT_VALIDATION_OK stage=' + args.stage)
        print('Report: ' + str(report_path))
        print('Review ZIP: ' + str(folder / 'review.zip'))
        return 0
    except KeyboardInterrupt:
        if report is not None:
            report.update(status='CANCELLED', finished_at_utc=now(), error='Cancelled by user')
            write_json(folder / 'joint-validation-report.json', report); write_review(folder, report)
        print('JOINT_VALIDATION_CANCELLED', file=sys.stderr)
        return 130
    except Exception as error:
        if report is not None:
            report.update(status='FAILED', finished_at_utc=now(), error=str(error))
            write_json(folder / 'joint-validation-report.json', report); write_review(folder, report)
        print('JOINT_VALIDATION_FAILED: ' + str(error), file=sys.stderr)
        if folder:
            print('Review ZIP: ' + str(folder / 'review.zip'), file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())

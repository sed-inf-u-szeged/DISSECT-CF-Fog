"""Re-audit a completed simulation in a new copy; never simulate or train again."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import uuid


def read(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def write(path, value):
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(value, indent=2, allow_nan=False) + '\n', encoding='utf-8')
    temporary.replace(path)


def digest(path):
    result = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            result.update(block)
    return result.hexdigest()


def inventory(root):
    return {p.relative_to(root).as_posix(): digest(p) for p in sorted(root.rglob('*')) if p.is_file()}


def select_result(root, *, latest_ui=False, session=None, output=None):
    if latest_ui:
        candidates = sorted((root / 'simulator/sim_res/mobility-ui').glob('*/config.json'),
                            key=lambda p: (p.stat().st_mtime_ns, str(p)), reverse=True)
        if not candidates:
            raise ValueError('No UI session found; supply --output with the saved result directory')
        session = candidates[0].parent
    if session is not None:
        session = session.resolve()
        progress = read(session / 'progress.json')
        if progress.get('stage') != 'FAILED':
            raise ValueError('The selected UI session is not FAILED. Do not audit a running session; use --output for an older completed simulation.')
        if not progress.get('output'):
            raise ValueError('This session failed before producing a complete simulation output')
        output = Path(progress['output']).resolve()
    else:
        output = output.resolve()
    manifest = read(output / 'multi-device.json')
    worker = read(output / 'multi-worker.json')
    load = read(output / 'node_load_model_summary.json')
    drain = read(output / 'drain-state.json')
    if not (manifest.get('status') == worker.get('status') == load.get('status') == 'COMPLETE'
            and manifest.get('run_id') == worker.get('run_id') == load.get('run_id') == output.name
            and drain.get('next_event_ms') == -1
            and drain['simulation_time_ms'] <= drain['simulation_limit_ms'] + 1):
        raise ValueError('The saved simulation is incomplete; re-audit cannot fill missing observations')
    return output, session


def copy_for_review(root, output):
    report_dir = root / 'simulator/sim_res/mobility-reaudit' / (
        datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-' + uuid.uuid4().hex[:12])
    report_dir.mkdir(parents=True, exist_ok=False)
    before = inventory(output)
    target = report_dir / output.name  # run_id is unchanged, including its directory basename.
    shutil.copytree(output, target)
    if inventory(target) != before:
        raise ValueError('The result copy differs from the source')
    write(report_dir / 'original-artifacts-sha256.json', before)
    return report_dir, target, before


LIVE_CHECK = r'''
const fs=require('node:fs'),path=require('node:path');
const root=process.argv[1],output=process.argv[2],live=process.argv[3];
const {readMobilityRun}=require(path.join(root,'predictor-ui/ui/mobility-results.js'));
const {LiveJournal}=require(path.join(root,'predictor-ui/ui/mobility-job.js'));
(async()=>{
 const journal=new LiveJournal(),nodeRecords=[];let offset;
 do{
  offset=journal.offset;const rows=await journal.read(live);
  // accept() validates every record; only NODE_LOAD history is needed below.
  // Device observation points and sequence/metadata remain in the journal.
  for(const row of rows)if(row.type==='NODE_LOAD')nodeRecords.push(row);
  journal.history=[];
 }while(journal.offset!==offset);
 journal.history=nodeRecords;
 if(journal.pending.trim())throw Error('Incomplete live journal tail');
 const data=readMobilityRun(output);
 if(!journal.meta || journal.meta.run_id!==data.multi.run_id)throw Error('Live/result run differs');
 for(const {id,data:device} of data.devices){
  const points=journal.points.get(id)||[];
  const observed=device.observations;
  if(points.length!==observed.length)throw Error('Live/result observation count differs: '+id);
  for(let i=0;i<points.length;i++){
   const a=points[i],b=observed[i];
   if(a.time_ms!==b.time_ms || a.latitude!==b.latitude || a.longitude!==b.longitude)
    throw Error('Live/result observed position differs: '+id+'/'+i);
  }
 }
 journal.verifyNodeLoad(data.nodeLoad);
 console.log('MOBILITY_REAUDIT_LIVE_PARITY_OK');
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
'''


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project-root', type=Path, default=Path(__file__).resolve().parents[3])
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--latest-ui', action='store_true')
    source.add_argument('--session', type=Path)
    source.add_argument('--output', type=Path)
    args = parser.parse_args(argv)
    report_dir = None
    report = dict(status='RUNNING', audit_fix='LARGE_RESULTS_V1_WITH_P03A_SINGLE_WINDOW_REPLAY', simulation_rerun=False,
                  retraining=False, numerical_tolerance=dict(rtol=1e-5, atol=1e-3), replay_batch_size=1)
    try:
        root = args.project_root.resolve()
        original, session = select_result(root, latest_ui=args.latest_ui, session=args.session, output=args.output)
        node = shutil.which('node')
        if not node:
            raise ValueError('Node.js must be on PATH')
        print('Original result: ' + str(original), flush=True)
        # Only a completed result copy receives new reports; source and frozen batch stay intact.
        print('Copying saved results for review; the original will be kept unchanged.', flush=True)
        report_dir, output, before = copy_for_review(root, original)
        report.update(original_output=str(original), reviewed_output=str(output),
                      original_session=str(session) if session else None,
                      auditor_sha256=digest(Path(__file__).with_name('audit_node_load_models.py')))
        write(report_dir / 'reaudit.json', report)
        print('Checking the saved display/accounting bundle before model replay.', flush=True)
        checker = root / 'predictor-ui/ui/check-mobility-results.js'
        with (report_dir / 'display-preflight.log').open('w', encoding='utf-8') as stream:
            checked = subprocess.run([node, '--max-old-space-size=4096', str(checker), str(output)],
                                     stdout=stream, stderr=subprocess.STDOUT, timeout=1800, check=False)
        preflight_log = (report_dir / 'display-preflight.log').read_text(encoding='utf-8', errors='replace')
        if checked.returncode or 'MOBILITY_UI_DATA_OK' not in preflight_log:
            raise ValueError('Display preflight failed; see ' + str(report_dir / 'display-preflight.log'))
        print('MOBILITY_DISPLAY_PREFLIGHT_OK. Continuing all saved-model and lifecycle audits.', flush=True)
        os.environ['CUDA_VISIBLE_DEVICES'] = '-1'
        os.environ.setdefault('TF_CPP_MIN_LOG_LEVEL', '2')
        # Match the load worker defaults. No oneDNN toggle or precision change is introduced.
        os.environ['MOBILITY_TF_THREADS'] = '1'
        os.environ.setdefault('TF_NUM_INTRAOP_THREADS', '1')
        os.environ.setdefault('TF_NUM_INTEROP_THREADS', '1')
        os.environ.setdefault('OMP_NUM_THREADS', '1')
        from mobility_online_lstm import tensorflow_runtime
        tf = tensorflow_runtime()
        from audit_node_load_models import audit as audit_load
        print('Replaying saved load models one issue time at a time; no training.', flush=True)
        load = audit_load(output, tf=tf)
        write(output / 'node_load_model_audit.json', load)
        print('Load-model audit PASSED; checking mobility, accounting and broker readiness.', flush=True)
        from audit_mobility_multi import audit_run
        devices, _ = audit_run(output, node, root / 'predictor-ui/ui/check-mobility-results.js', tf)
        from audit_broker_warmup import audit as audit_broker
        if (output / 'broker_orchestration_summary.json').is_file():
            write(output / 'broker_orchestration_audit.json', audit_broker(output))
        live_parity = 'NOT_AVAILABLE_OUTPUT_ONLY'
        if session is not None:
            if not (session / 'live.jsonl').is_file():
                raise ValueError('Missing original live journal')
            checked = subprocess.run([node, '--max-old-space-size=4096', '-e', LIVE_CHECK, str(root), str(output), str(session / 'live.jsonl')],
                                     capture_output=True, text=True, encoding='utf-8', timeout=1800)
            (report_dir / 'live-parity.log').write_text(checked.stdout + checked.stderr, encoding='utf-8')
            if checked.returncode or 'MOBILITY_REAUDIT_LIVE_PARITY_OK' not in checked.stdout:
                raise ValueError('Live/result comparison failed; see ' + str(report_dir / 'live-parity.log'))
            live_parity = 'PASSED'
        allowed = {'node_load_model_audit.json', 'worker-pool-audit.json', 'ui-validation.log',
                   'broker_orchestration_audit.json', 'audit.json'}
        after = inventory(output)
        if {k:v for k,v in after.items() if k not in allowed} != {k:v for k,v in before.items() if k not in allowed}:
            raise ValueError('Re-audit modified simulation data or models')
        if inventory(original) != before:
            raise ValueError('Original result changed during re-audit')
        write(output / 'audit.json', dict(status='COMPLETE', devices=devices, accounting='PASSED',
                   feature_isolation='PASSED', saved_model_replay='PASSED',
                   audit_fix=report['audit_fix'], original_output=str(original), live_parity=live_parity))
        report.update(status='PASSED', tensorflow=tf.__version__, load_model_audit=load,
                      live_parity=live_parity, original_unchanged=True, simulation_artifacts_unchanged=True)
        write(report_dir / 'reaudit.json', report)
        print('MOBILITY_REAUDIT_OK', flush=True)
        print('Open mobility results: ' + str(output), flush=True)
        print('Original failed session and results were preserved. Open this reviewed copy in the UI.', flush=True)
        return 0
    except Exception as error:
        import traceback
        if report_dir is not None:
            report.update(status='FAILED', error=str(error))
            write(report_dir / 'reaudit.json', report)
            (report_dir / 'failure.log').write_text(traceback.format_exc(), encoding='utf-8')
        print('MOBILITY_REAUDIT_FAILED: ' + str(error), file=sys.stderr, flush=True)
        if report_dir is not None:
            print('Diagnostics: ' + str(report_dir), file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())

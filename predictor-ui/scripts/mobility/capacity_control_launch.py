"""Explicit launch wiring for S07b/S08a; no capacity policy is implemented here."""
import json
from pathlib import Path
import subprocess

# The initial S07b example preset, not an optimized budget or a hardware limit.
UI_PRESET = """# Initial predictive capacity preset; simulation units, not host resources.
processing_budget_per_ms=0.016
memory_budget_bytes=34359738368
clearance_target_ms=300000
forecast_horizon_ms=180000
scale_down_hold_ms=120000
cooldown_ms=120000
max_instances_per_node=8
max_task_batches=10000
startup_delay_ms=120000
drain_grace_ms=60000
boundary_margin_meters=1
idle_reclaim_after_ms=300000
starvation_wait_ms=120000
"""


def ui_capacity_file(config, session):
    enabled = config.get('capacityControl', False)
    if type(enabled) is not bool:
        raise ValueError('capacityControl must be boolean')
    if not enabled:
        return None
    target = Path(session) / 'capacity-control.properties'
    data = UI_PRESET.encode('utf-8')
    if target.exists():
        if target.read_bytes() != data:
            raise ValueError('Existing session capacity settings differ; start a new session')
    else:
        with target.open('xb') as stream:
            stream.write(data)
    return target


def read_capacity_settings(file):
    if file is None:
        return None
    with Path(file).open('rb') as stream:
        data = stream.read(65537)
    if not data or len(data) > 65536:
        raise ValueError('Capacity settings must be a non-empty file of at most 64 KiB')
    # Java reads UTF-8 Properties. Normalize a PowerShell UTF-8 BOM before freezing.
    return data.decode('utf-8-sig').replace('\r\n', '\n').replace('\r', '\n').encode('utf-8')


def controlled_command(command, settings_file):
    result = list(command)
    if settings_file is not None:
        if any(value.startswith('--capacity-control=') for value in result):
            raise ValueError('Capacity settings were already supplied')
        result.append('--capacity-control=' + str(Path(settings_file).resolve()))
    return result


def capacity_sources(root):
    """Compile current control sources into the isolated run, never an old jar copy."""
    base = 'simulator/src/main/java/hu/u_szeged/inf/fog/simulator/'
    folder = Path(root) / base / 'prediction/balance'
    required = ('CapacityControlConfig', 'CapacityTraceWriter', 'CapacityTraceJson',
                'PredictiveCapacityController', 'CapacitySimulationLoop', 'CapacityBalancePolicy',
                'NodeDemandEstimator', 'NodeStateReader')
    for name in required:
        if not (folder / (name + '.java')).is_file():
            raise ValueError('S01-S08a capacity sources are missing: ' + name)
    paths = [p.relative_to(root).as_posix() for p in sorted(folder.glob('*.java'))]
    for name in ('application/CapacityStartExecutor', 'application/CapacityLifecycleExecutor',
                 'prediction/ForecastSnapshot'):
        relative = base + name + '.java'
        if not (Path(root) / relative).is_file():
            raise ValueError('Capacity source is missing: ' + relative)
        paths.append(relative)
    return paths


def audit_capacity(output, expected_settings, node, reader):
    output = Path(output)
    manifest = json.loads((output / 'multi-device.json').read_text(encoding='utf-8'))
    enabled = expected_settings is not None
    if manifest.get('capacity_control', False) is not enabled:
        raise ValueError('Requested capacity mode differs from the saved simulation')
    if not enabled:
        return {'mode': 'native', 'recording': 'NOT_REQUESTED'}
    if (output / 'capacity-control.properties').read_bytes() != expected_settings:
        raise ValueError('Executed capacity settings differ from the frozen launch settings')
    if manifest.get('capacity_mode') != 'predictive-capacity-v1':
        raise ValueError('Saved capacity mode is unsupported')
    run_id = manifest.get('run_id')
    if run_id != output.name:
        raise ValueError('Saved capacity run identity differs')
    result = subprocess.run([str(node), str(reader), str(output), run_id],
                            capture_output=True, text=True, encoding='utf-8', timeout=180)
    if result.returncode:
        raise ValueError('Capacity recording validation failed: ' + result.stderr[-2000:])
    record = json.loads(result.stdout)
    if (record.get('status') != 'COMPLETE' or record.get('runId') != run_id
            or record.get('controlFinished') is not True or record.get('decisions', 0) < 1):
        raise ValueError('Capacity recording did not finish; retain logs and partial results')
    return {'mode': 'predictive-capacity-v1', **record}

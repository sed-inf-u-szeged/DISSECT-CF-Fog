"""Check that buffered live frames contain their own completed prediction state."""
import argparse
import csv
import json
from pathlib import Path
import math
from build_mobility_windows import read_json, require


def records(path):
    with path.open(encoding='utf-8', newline='') as stream:
        return list(csv.DictReader(stream))


def check(journal, output):
    events = [json.loads(line) for line in journal.read_text(encoding='utf-8').splitlines() if line]
    require([e['sequence'] for e in events] == list(range(1, len(events) + 1)), 'Incomplete live sequence')
    manifest = read_json(output / 'multi-device.json')
    require(events[0]['type'] == 'META' and events[0]['run_id'] == manifest['run_id'], 'Wrong live run')
    checked = forecasts = comparisons = drained = 0
    for device in range(manifest['device_count']):
        child = output / 'devices' / str(device)
        frames = [e for e in events if e.get('type') == 'FRAME' and e.get('sampled') and e.get('device_id') == device]
        samples = records(child / 'mobility_samples.csv')
        require(len(frames) == len(samples) == manifest['expected_observations_per_device'], 'Missing live device frames')
        selected = {int(r['origin_ms']): r for r in records(child / 'shared_selected_predictions.csv')}
        candidate_file = child / 'comparison_predictions.csv'
        candidates = {(r['model'], int(r['origin_ms'])): r for r in records(candidate_file)} if candidate_file.exists() else {}
        for index, (frame, sample) in enumerate(zip(frames, samples)):
            now = int(sample['time_ms'])
            require(frame['time_ms'] == now and frame['connection'] == sample['current_node'], 'Live observation differs')
            state = frame['lifecycle']
            require(state['observations'] == index + 1 and state['error_target_ms'] <= now,
                    'Stale lifecycle state or future evaluation in live frame')
            forecast = state.get('forecast')
            if forecast is not None:
                expected = selected.get(now)
                require(expected is not None and forecast['origin_ms'] == now
                        and forecast['target_ms'] == now + 60000 and forecast['model'] == expected['model'],
                        'Live selection uses a stale or different forecast')
                for field, saved in [('latitude', 'predicted_latitude_deg'), ('longitude', 'predicted_longitude_deg')]:
                    require(math.isclose(forecast[field], float(expected[saved]), rel_tol=0, abs_tol=1e-9), 'Live selected coordinates differ')
                forecasts += 1
            comparison = frame.get('comparison')
            if comparison is not None:
                require(comparison['time_ms'] == now and all(e['target_ms'] <= now for e in comparison['latest']),
                        'Stale comparison state or future comparison evaluation')
                for predicted in comparison['forecasts']:
                    expected = candidates.get((predicted['model'], now))
                    require(expected is not None and str(predicted['device_id']) == str(device)
                            and predicted['origin_ms'] == now and predicted['target_ms'] == now + 60000,
                            'Live candidate uses another device or time')
                    for field in ('predicted_latitude_deg', 'predicted_longitude_deg'):
                        require(math.isclose(predicted[field], float(expected[field]), rel_tol=0, abs_tol=1e-9), 'Live candidate coordinates differ')
                    comparisons += 1
            checked += 1
        for frame in [e for e in events if e.get('type') == 'FRAME' and not e.get('sampled') and e.get('device_id') == device]:
            require(frame['time_ms'] > int(samples[-1]['time_ms'])
                    and frame['lifecycle']['observations'] == len(samples)
                    and 'forecast' not in frame['lifecycle'], 'Task-drain frame retained stale prediction state')
            drained += 1
    return dict(status='PASSED', frames=checked, drain_frames=drained,
                selected_forecasts=forecasts, comparison_forecasts=comparisons)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('journal', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    print(json.dumps(check(args.journal, args.output), indent=2))

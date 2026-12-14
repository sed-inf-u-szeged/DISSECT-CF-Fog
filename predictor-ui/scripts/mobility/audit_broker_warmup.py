"""Verify event-time connectivity, causal CV decisions, bounded leases and measured upload delays."""
import csv
import json
import math
from pathlib import Path
import statistics

from audit_joint_handover import digest, digest_without_run_id, demand_trace, inspect_run, properties, read_json, require


def rows(path):
    with Path(path).open(encoding='utf-8-sig', newline='') as stream:
        return list(csv.DictReader(stream))


def covered(node, lat, lon):
    a, b = math.radians(node['latitude']), math.radians(lat)
    q = math.sin((a-b)/2)**2 + math.cos(a)*math.cos(b)*math.sin(math.radians(node['longitude']-lon)/2)**2
    return 12756274 * math.asin(min(1,math.sqrt(q))) <= node['radius']


def audit(output):
    output = Path(output)
    summary = read_json(output / 'broker_orchestration_summary.json')
    manifest = read_json(output / 'multi-device.json')
    config = properties(output / 'scenario-effective.properties')
    require(summary['status'] == 'COMPLETE' and summary['run_id'] == manifest['run_id'], 'Incomplete orchestration run')
    accounting = summary.get('connection_accounting')
    require(accounting in (None, 'RIGHT_CENSORED_AT_SIMULATION_END_V1'), 'Unknown connection accounting contract')
    censored = accounting is not None
    connection_end = None
    if censored:
        drain = read_json(output / 'drain-state.json')
        connection_end = summary.get('connection_window_end_ms')
        require(type(connection_end) is int and summary.get('connection_window_start_ms') == 0
                and drain.get('next_event_ms') == -1
                and connection_end == drain.get('simulation_time_ms')
                and 0 <= connection_end <= drain['simulation_limit_ms'] + 1,
                'Connection cutoff differs from final settlement')
    enabled = config['broker_policy'] == 'cv-prewarm'
    require(config['broker_policy'] in ('reactive', 'cv-prewarm') and summary['broker_policy'] == config['broker_policy'], 'Policy mismatch')
    require(summary['broker_control'] is enabled and manifest['broker_control'] is enabled
            and summary['association_control'] is False and summary['offload_control'] is False, 'Wrong control scope')
    require(summary['forecast_horizon_ms'] == 60000 and summary['lease_grace_ms'] == 30000, 'Unexpected lease or forecast horizon')
    end = int(config['duration_minutes']) * 60000
    topology = read_json(output / 'node_topology.json')
    nodes = {n['name']:n for n in topology['nodes']}
    require(summary['energy_window_start_ms'] == 0 and summary['energy_window_end_ms'] == end, 'Unequal energy comparison window')
    forecasts = {}
    for d in range(manifest['device_count']):
        for r in rows(output / 'devices' / str(d) / 'position_baseline_predictions.csv'):
            if r['model'] == 'ConstantVelocity':
                key = (str(d), int(r['origin_ms']))
                require(key not in forecasts, 'Duplicate CV prediction')
                forecasts[key] = r
    # Stream long 100-device traces; do not retain another full copy of the events.
    timeline = output / 'broker_orchestration_events.jsonl'
    states, previous, starts, gaps, gap_counts = {}, {}, {}, {}, {}
    broker_states, broker_since, broker_running, broker_startup = {}, {}, {}, {}
    leases, decisions = {}, {}
    grants = consumed = expired = cancelled = requests = 0
    previous_time = -1
    cutoff_seen = False
    expected_devices = {str(i) for i in range(manifest['device_count'])}
    def event_rows():
        with timeline.open(encoding='utf-8-sig') as stream:
            for line in stream:
                yield json.loads(line)
    for event in event_rows():
        t = event['time_ms']; device = event['device_id']; node = event['node']; kind = event['event']
        require(not cutoff_seen and event['run_id'] == manifest['run_id'] and type(t) is int
                and t >= 0 and t >= previous_time and (connection_end is None or t <= connection_end),
                'Invalid event chronology or events after connection cutoff')
        require(device in expected_devices if kind in ('CONNECTION', 'DECISION', 'LEASE_GRANTED', 'LEASE_RELEASED', 'PREWARM_REQUEST')
                else device == '', 'Unknown orchestration device')
        previous_time = t
        if kind == 'BROKER_INITIAL':
            require(t == 0 and node not in broker_states, 'Invalid broker initial state')
            broker_states[node] = event['state']; broker_since[node] = 0
            broker_running[node] = broker_startup[node] = 0
        elif kind == 'BROKER_STATE':
            require(event['from_state'] == broker_states[node], 'Discontinuous broker trace')
            span = max(0, min(t, end) - min(broker_since[node], end))
            if broker_states[node] == 'RUNNING': broker_running[node] += span
            if broker_states[node] == 'STARTUP': broker_startup[node] += span
            broker_states[node] = event['to_state']; broker_since[node] = t
        elif kind == 'CONNECTION':
            require(event['from_node'] == states.get(device, 'NONE') and node == event['to_node'], 'Discontinuous device trace')
            require(event['from_node'] != node, 'Redundant connection event')
            if node == 'NONE' and device in previous:
                require(device not in starts, 'Duplicate disconnection')
                starts[device] = t; gap_counts[device] = gap_counts.get(device, 0) + 1
            if node != 'NONE':
                require(broker_states[node] == 'RUNNING', 'Connected to a broker before it was ready')
                if device in starts: gaps[device] = gaps.get(device, 0) + t - starts.pop(device)
                previous[device] = node
            states[device] = node
        elif kind == 'DECISION':
            key = (device, t); f = forecasts.get(key)
            require(f is not None and key not in decisions, 'Decision has no unique published CV forecast')
            require(event['origin_ms'] == t and event['target_ms'] == t + 60000 == int(f['target_ms'])
                    and event['model'] == f['model'] and event['model_version'] == f['model_version'], 'Noncausal forecast metadata')
            for name in ('predicted_latitude_deg', 'predicted_longitude_deg'):
                require(math.isclose(event[name], float(f[name]), rel_tol=0, abs_tol=1e-12), 'Decision differs from published forecast')
            require(event['current_node'] == states.get(device, 'NONE') and event['policy'] == config['broker_policy'], 'Stale control state')
            lat, lon = event['predicted_latitude_deg'], event['predicted_longitude_deg']
            current = nodes.get(event['current_node'])
            if current and covered(current,lat,lon):
                require(event['reason']=='RETAIN_CURRENT' and node=='NONE', 'Unnecessary handover decision')
            else:
                candidates=[n for n in topology['nodes'] if n['serviceable'] and covered(n,lat,lon)]
                running=[n for n in candidates if broker_states[n['name']]=='RUNNING']
                expected=(running or candidates)[0]['name'] if candidates else 'NONE'
                require(node==expected and event['reason']==('EXPECTED_HANDOVER' if candidates else 'NO_PREDICTED_COVERAGE'),
                        'Destination does not follow predicted coverage and broker availability')
            decisions[key] = event
        elif kind == 'LEASE_GRANTED':
            decision = decisions.get((device, t))
            require(enabled and decision is not None and decision['reason'] == 'EXPECTED_HANDOVER'
                    and decision['node'] == node and node != decision['current_node'], 'Lease not justified by prediction')
            require(device not in leases and event['target_ms'] == t + 60000 and event['until_ms'] == t + 90000, 'Invalid lease bounds')
            leases[device] = event; grants += 1
        elif kind == 'LEASE_RELEASED':
            lease = leases.pop(device, None)
            require(lease is not None and lease['node'] == node and lease['until_ms'] == event['until_ms'], 'Unknown released lease')
            require(t <= lease['until_ms'], 'Lease released after its deadline')
            reason = event['reason']
            if reason == 'EXPIRED':
                require(t == lease['until_ms'], 'Expiry was not processed at its deadline'); expired += 1
            elif reason == 'CONSUMED':
                require(states.get(device) == node, 'Lease consumed without a real connection'); consumed += 1
            elif reason != 'RENEWED': cancelled += 1
        elif kind == 'PREWARM_REQUEST':
            require(enabled and device in leases and leases[device]['node'] == node, 'Wake without a current reservation')
            requests += 1
        elif kind == 'CONNECTION_OBSERVATION_END':
            require(censored and node == 'NONE' and t == connection_end
                    and event.get('window_start_ms') == 0 and event.get('window_end_ms') == t
                    and event.get('open_gap_count') == len(starts), 'Invalid connection cutoff event')
            cutoff_seen = True
        else:
            raise ValueError('Unknown orchestration event: ' + kind)
    require(not leases and summary.get('pending_leases') == 0, 'Unfinished reservations')
    require(set(previous) == expected_devices and set(summary['devices']) == expected_devices,
            'Missing or unexpected device connection records')
    closed_gaps = dict(gaps)
    if censored:
        require(cutoff_seen, 'Missing connection cutoff event')
        open_ms = {device: connection_end - start for device, start in starts.items()}
        require(summary.get('open_gap_count') == len(starts)
                and summary.get('open_gap_disconnected_ms') == sum(open_ms.values()), 'Incorrect open-gap totals')
        for device, span in open_ms.items():
            gaps[device] = gaps.get(device, 0) + span
    else:
        require(not starts, 'Legacy run has unfinished connections without a cutoff')
    require(len(decisions) == len(forecasts), 'Not every published CV forecast was considered')
    require(summary['disconnected_ms'] == sum(gaps.values()) and summary['gap_count'] == sum(gap_counts.values()), 'Incorrect disconnect totals')
    for device, values in summary['devices'].items():
        require(values['disconnected_ms'] == gaps.get(device, 0) and values['gap_count'] == gap_counts.get(device, 0), 'Incorrect device disconnect totals')
        if censored:
            require(values.get('closed_gap_disconnected_ms') == closed_gaps.get(device, 0)
                    and 'open_gap_start_ms' in values and values['open_gap_start_ms'] == starts.get(device)
                    and values.get('open_gap_disconnected_ms') == open_ms.get(device, 0), 'Incorrect device open-gap accounting')
    for key, value in (('leases_granted', grants), ('leases_consumed', consumed), ('leases_expired', expired), ('leases_cancelled', cancelled)):
        require(summary[key] == value, 'Incorrect lease count: ' + key)
    require(enabled or grants == requests == 0, 'Reactive baseline performed proactive actions')
    require({n['node'] for n in summary['nodes']} == set(broker_states), 'Incomplete energy node set')
    for n in summary['nodes']:
        node = n['node']; tail = max(0, end - broker_since[node])
        if broker_states[node] == 'RUNNING': broker_running[node] += tail
        if broker_states[node] == 'STARTUP': broker_startup[node] += tail
        require(n['broker_running_ms_in_energy_window'] == broker_running[node]
                and n['broker_startup_ms_in_energy_window'] == broker_startup[node], 'Broker on-time does not match events')
        require(math.isfinite(n['energy_joules']) and n['energy_joules'] >= 0, 'Invalid measured energy')
    require(math.isclose(sum(n['energy_joules'] for n in summary['nodes']), summary['energy_joules'], rel_tol=1e-12), 'Energy total mismatch')
    demand_rows = rows(output / 'device_demand_schedule.csv')
    demand = {(str(int(r['device_id'])), int(r['measurement_started_ms']) + 1): int(r['bytes']) for r in demand_rows}
    require(len(demand) == len(demand_rows), 'Duplicate generated-demand records')
    latency_rows = rows(output / 'device_upload_latency.csv')
    seen, objects, delays, size = set(), set(), [], 0
    for r in latency_rows:
        key = (r['device_id'], int(r['generated_ms'])); delay = int(r['uploaded_ms']) - int(r['generated_ms'])
        require(r['run_id'] == manifest['run_id'] and key in demand and key not in seen and r['object_id'] not in objects, 'Mixed or duplicate upload')
        require(int(r['bytes']) == demand[key] and int(r['latency_ms']) == delay >= 0, 'Incorrect upload delay or bytes')
        require(r['receiving_node'] in broker_states, 'Unknown receiving node')
        seen.add(key); objects.add(r['object_id']); delays.append(delay); size += int(r['bytes'])
    require(seen == set(demand) and size == manifest['generated_bytes'] == summary['uploaded_bytes'], 'Incomplete upload timing records')
    delays.sort()
    require(summary['upload_count'] == len(delays)
            and math.isclose(summary['upload_latency_mean_ms'], statistics.mean(delays) if delays else 0, rel_tol=1e-12)
            and summary['upload_latency_p95_ms'] == (delays[math.ceil(len(delays)*.95)-1] if delays else 0)
            and summary['upload_latency_max_ms'] == (max(delays) if delays else 0), 'Upload statistics differ from raw events')
    return dict(status='PASSED', decisions=len(decisions), uploaded_objects=len(delays),
                connection_accounting=accounting or 'LEGACY_CLOSED_GAPS',
                connection_window_end_ms=connection_end, open_gap_count=len(starts),
                gap_count=sum(gap_counts.values()), disconnected_ms=sum(gaps.values()), prewarm_requests=requests,
                evidence_sha256={name:digest(output/name) for name in ('broker_orchestration_summary.json',
                    'broker_orchestration_events.jsonl','device_upload_latency.csv','device_demand_schedule.csv')})


def compare(reactive, prewarm):
    reactive, prewarm = Path(reactive), Path(prewarm)
    base, warm = (read_json(p/'broker_orchestration_summary.json') for p in (reactive, prewarm))
    audits = {'reactive':audit(reactive), 'cv-prewarm':audit(prewarm)}
    for p in (reactive, prewarm): inspect_run(p)
    a, b = (properties(p/'scenario-effective.properties') for p in (reactive, prewarm))
    require(a['broker_policy'] == 'reactive' and b['broker_policy'] == 'cv-prewarm', 'Incorrect pair order')
    require({k:v for k,v in a.items() if k!='broker_policy'} == {k:v for k,v in b.items() if k!='broker_policy'}, 'Scenarios differ beyond readiness policy')
    require(demand_trace(reactive) == demand_trace(prewarm), 'Generated demand differs')
    require(digest_without_run_id(reactive/'node_topology.json') == digest_without_run_id(prewarm/'node_topology.json'), 'Infrastructure differs')
    for d in range(len(base['devices'])):
        path = Path('devices')/str(d)/'mobility_samples.csv'
        norm = lambda rs: [{k:v for k,v in r.items() if k not in ('run_id','current_node')} for r in rs]
        require(norm(rows(reactive/path)) == norm(rows(prewarm/path)), 'Observed movement differs: '+str(d))
    require(warm['disconnected_ms'] == 0 and warm['disconnected_ms'] <= base['disconnected_ms'], 'Prewarm did not remove observed event-time gaps')
    require(warm['leases_consumed'] > 0, 'No real predictive reservation was consumed')
    return dict(status='PASSED', seed=int(a['seed']), reactive=str(reactive), prewarm=str(prewarm), audits=audits,
                disconnected_ms={'reactive':base['disconnected_ms'],'cv-prewarm':warm['disconnected_ms']},
                upload_mean_ms={'reactive':base['upload_latency_mean_ms'],'cv-prewarm':warm['upload_latency_mean_ms']},
                upload_p95_ms={'reactive':base['upload_latency_p95_ms'],'cv-prewarm':warm['upload_latency_p95_ms']},
                upload_max_ms={'reactive':base['upload_latency_max_ms'],'cv-prewarm':warm['upload_latency_max_ms']},
                energy_joules={'reactive':base['energy_joules'],'cv-prewarm':warm['energy_joules']},
                energy_delta_joules=warm['energy_joules']-base['energy_joules'],
                broker_running_ms_delta=sum(n['broker_running_ms_in_energy_window'] for n in warm['nodes'])
                    -sum(n['broker_running_ms_in_energy_window'] for n in base['nodes']),
                same_movement_and_generated_demand=True, energy_window_ms=[0,base['energy_window_end_ms']])

'use strict';
// S08a data reader only. No UI, simulation mutation or reconstruction from future actual samples.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {TextDecoder} = require('node:util');
const FILE = 'capacity-control-trace.jsonl';
const MAX_FILE = 2 * 1024 ** 3, MAX_LINE = 16 * 1024 ** 2;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const FORECAST_STATUS = ['AVAILABLE','NOT_OBSERVED','WARMING_UP','UPDATING','DISABLED','SAMPLING_ENDED',
  'FAILED','AFTER_CUTOFF','EXPIRED','OUTSIDE_HORIZON','IDENTITY_MISMATCH'];
const STAGES = ['BUDGET_RESERVED','RESERVED','IMAGE_TRANSFER','STARTING','READY','FAILED_HELD',
  'FAILED_RELEASED','RELEASED','HELD_UNAVAILABLE'];
function check(ok, text) { if (!ok) throw new Error('Capacity control results: ' + text); }
function int(n, label) { check(Number.isSafeInteger(n) && n >= 0, 'invalid ' + label); return n; }
function num(n, label) { check(Number.isFinite(n) && n >= 0, 'invalid ' + label); return n; }
function str(s, label) { check(typeof s === 'string' && s.length > 0, 'invalid ' + label); return s; }
function bool(b, label) { check(typeof b === 'boolean', 'invalid ' + label); }
function list(a, label) { check(Array.isArray(a), 'missing ' + label); return a; }
function oneOf(v, values, label) { check(values.includes(v), 'unknown ' + label); }
function exactSet(values, expected, label) {
  check(values.length === expected.size && new Set(values).size === values.length && values.every(v => expected.has(v)), label + ' differs');
}
function finiteTree(value) {
  if (typeof value === 'number') check(Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)), 'unsafe JSON number');
  else if (value && typeof value === 'object') for (const v of Object.values(value)) finiteTree(v);
}
function locate(root, name) {
  const file = path.join(root, name);
  if (!fs.existsSync(file)) return null;
  const resolved = fs.realpathSync(file);
  check(resolved.startsWith(root + path.sep) && fs.statSync(resolved).isFile(), 'file leaves selected run: ' + name);
  check(fs.statSync(resolved).size <= MAX_FILE, 'file exceeds 2 GiB');
  return resolved;
}
function metadata(root, name) {
  const file = locate(root, name); if (!file) return null;
  check(fs.statSync(file).size <= 1024 ** 2, 'oversized metadata');
  const value = JSON.parse(fs.readFileSync(file, 'utf8')); finiteTree(value); return value;
}
function* lines(file) {
  const fd = fs.openSync(file, 'r'), decoder = new TextDecoder('utf-8', {fatal:true});
  let pending = Buffer.alloc(0), total = 0;
  try {
    const buffer = Buffer.alloc(256 * 1024); let size;
    while ((size = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      total += size; check(total <= MAX_FILE, 'file exceeds 2 GiB while reading');
      pending = Buffer.concat([pending, buffer.subarray(0,size)]);
      let begin = 0, end;
      while ((end = pending.indexOf(10, begin)) !== -1) {
        check(end - begin + 1 <= MAX_LINE, 'record exceeds 16 MiB');
        const raw = pending.subarray(begin,end + 1);
        yield {raw, text:decoder.decode(raw), terminated:true}; begin = end + 1;
      }
      pending = pending.subarray(begin);
      check(pending.length <= MAX_LINE, 'record exceeds 16 MiB');
    }
    if (pending.length) yield {raw:pending, text:null, terminated:false};
  } finally { fs.closeSync(fd); }
}
function resource(r) {
  check(r && typeof r === 'object', 'missing resources');
  for (const k of ['cpu_count','processing_per_core_per_ms','processing_per_ms']) num(r[k], k);
  int(r.memory_bytes,'memory bytes'); bool(r.minimum_processing,'minimum processing');
}
function position(p) {
  check(p && Number.isFinite(p.latitude) && Math.abs(p.latitude) <= 90
    && Number.isFinite(p.longitude) && Math.abs(p.longitude) <= 180, 'invalid position');
}
function instance(v, at) {
  int(v.instance_id,'instance id'); str(v.state,'native state');
  for (const k of ['busy','native_ready','draining']) bool(v[k],k);
  if (v.allocated !== null) resource(v.allocated);
  if (v.host_index !== null) int(v.host_index,'host index');
  check((v.allocated === null) === (v.host_index === null), 'allocation host differs');
  if (v.task !== null) {
    int(v.task.input_bytes,'task bytes'); check(int(v.task.started_at_ms,'task start') <= at,'future task start');
    num(v.task.initial_compute_work,'initial work'); num(v.task.remaining_compute_work,'remaining work');
    if (v.task.accounted_at_ms !== null) check(int(v.task.accounted_at_ms,'checkpoint') <= at,'future checkpoint');
    bool(v.task.registered,'registered');
  }
}
function snapshot(n, at, ids) {
  check(n && ids.has(n.node_id) && n.observed_at_ms === at,'snapshot identity/time differs');
  for (const k of ['queued_bytes','running_tasks','running_input_bytes','completed_tasks','completed_input_bytes','incoming_transfers']) int(n[k],k);
  if (n.remaining_compute_work !== null) num(n.remaining_compute_work,'remaining work');
  if (n.position !== null) position(n.position);
  oneOf(n.coverage?.kind,['FINITE','UNBOUNDED','NOT_APPLICABLE','UNKNOWN'],'coverage kind');
  if (n.coverage.kind === 'FINITE') int(n.coverage.radius_meters,'coverage radius');
  else check(n.coverage.radius_meters === null,'unexpected coverage radius');
  const hosts = list(n.hosts,'hosts'), indices = new Set();
  for (const h of hosts) {
    int(h.index,'host index'); check(!indices.has(h.index),'duplicate host'); indices.add(h.index);
    str(h.state,'host state'); resource(h.total); resource(h.free); resource(h.available_including_reservations);
  }
  const apps = list(n.applications,'applications'), appIds = new Set(), vmIds = new Set();
  for (const a of apps) {
    str(a.application_id,'application id'); check(!appIds.has(a.application_id),'duplicate application'); appIds.add(a.application_id);
    bool(a.accepts_device_data,'accepts data'); if (a.instance_spec !== null) resource(a.instance_spec);
    int(a.task_max_input_bytes,'batch bytes'); num(a.full_batch_compute_work,'batch work'); num(a.compute_work_per_input_byte,'work per byte');
    int(a.dispatch_interval_ms,'dispatch interval'); if (a.next_dispatch_at_ms !== null) int(a.next_dispatch_at_ms,'next dispatch');
    for (const v of list(a.instances,'instances')) {
      instance(v,at); check(!vmIds.has(v.instance_id),'duplicate instance'); vmIds.add(v.instance_id);
      check(v.host_index === null || indices.has(v.host_index),'unknown instance host');
    }
  }
  if (n.broker !== null) instance(n.broker,at);
}
function forecast(f, kind, subject, run, at, horizon) {
  check(f && f.kind === kind,'forecast kind differs'); oneOf(f.status,FORECAST_STATUS,'forecast status');
  str(f.source_run_id,'forecast run'); str(f.subject_id,'forecast subject');
  if (f.status !== 'IDENTITY_MISMATCH') check(f.source_run_id === run && f.subject_id === subject,'forecast identity differs');
  if (f.source_time_ms !== null) {
    int(f.source_time_ms,'forecast source time');
    check(f.source_time_ms <= at || ['AFTER_CUTOFF','IDENTITY_MISMATCH'].includes(f.status),'future forecast source');
  }
  if(f.control_preference!=null)check(['auto','HoldPosition','ConstantVelocity','IMM/Kalman','LR','ARIMA','SeasonalNaive32','LSTM','TCN','GRU','PatchTST'].includes(f.control_preference),'unknown control preference');
  if(f.selection_reason!=null)check(['SAMPLING_ENDED','PREFERRED_BASELINE','PREFERRED_NOT_QUALIFIED_OR_UNAVAILABLE','PREFERRED_QUALIFIED','BASELINE_WARMUP','BEST_MATURED_COMMON_WINDOW'].includes(f.selection_reason),'unknown selection reason');
  if (f.status !== 'AVAILABLE') { check(f.prediction === null,'unavailable forecast has values'); return; }
  const p = f.prediction; check(p && f.source_time_ms !== null,'missing available prediction');
  str(p.model,'model'); str(p.predictor,'predictor'); check(typeof p.model_version === 'string','invalid model version');
  for (const k of ['origin_ms','published_at_ms','selected_at_ms','target_ms']) int(p[k],k);
  check(p.origin_ms <= p.published_at_ms && p.published_at_ms <= p.selected_at_ms && p.selected_at_ms <= at
    && p.target_ms > at && p.target_ms - at <= horizon && f.source_time_ms === p.selected_at_ms,'non-causal prediction');
  if (kind === 'POSITION') {
    position(p.observed_position); position(p.predicted_position); check(p.queued_bytes === null,'position forecast has queue bytes');
    if (p.derivation != null) {
      check(p.derivation === 'LINEAR_DISPLACEMENT_EXTENSION','unknown position derivation');
      position(p.source_predicted_position);
      check(p.source_target_ms === p.origin_ms + 60000 && p.target_ms > p.source_target_ms,'invalid source horizon');
      const ratio=(p.target_ms-p.origin_ms)/60000;
      for (const axis of ['latitude','longitude']) {
        const expected=p.observed_position[axis]+ratio*(p.source_predicted_position[axis]-p.observed_position[axis]);
        check(Math.abs(expected-p.predicted_position[axis])<1e-9,'control extension differs from source');
      }
    }
  } else {
    check(p.derivation == null,'queue cannot use position extrapolation');
    num(p.queued_bytes,'predicted queued bytes'); check(p.observed_position === null && p.predicted_position === null,'queue forecast has positions');
  }
}
function measure(m) {
  oneOf(m?.status,['FINITE','UNBOUNDED','UNAVAILABLE'],'estimate status');
  if (m.status === 'FINITE') num(m.value,'estimate'); else check(m.value === null,'unavailable estimate has value');
}
function placement(p) { int(p.host_index,'placement host'); num(p.processing_per_ms,'placement processing'); int(p.memory_bytes,'placement memory'); }
function validatePlan(p, h, ids, sequence, lastAt) {
  check(p.sequence === sequence && p.decision_id === h.run_id + '/capacity/' + sequence,'decision sequence differs');
  check(int(p.at_ms,'decision time') > lastAt,'decision time is not increasing');
  bool(p.sampling_ended,'sampling ended'); bool(p.producers_settled,'producers settled');
  check(!p.producers_settled || p.sampling_ended,'terminal drain before sampling ended');
  const terminal = list(p.terminal_quiet_nodes,'terminal nodes'); check(new Set(terminal).size === terminal.length && terminal.every(id => ids.has(id)),'invalid terminal nodes');
  check(p.budget?.processing_per_ms === h.config.processing_budget_per_ms && p.budget.memory_bytes === h.config.memory_budget_bytes,'budget differs from configuration');
  for (const k of ['charged_processing_per_ms','additional_processing_per_ms']) num(p.budget[k],k);
  for (const k of ['charged_memory_bytes','additional_memory_bytes']) int(p.budget[k],k);
  bool(p.budget.existing_budget_exceeded,'budget exceeded'); bool(p.budget.commitments_known,'commitments known');
  const nodes = list(p.nodes,'planned nodes'); exactSet(nodes.map(n => n.node_id),ids,'planned node scope');
  for (const n of nodes) {
    check(n.before?.node_id === n.node_id,'before node differs'); snapshot(n.before,p.at_ms,ids);
    forecast(n.workload_forecast,'QUEUED_BYTES',n.node_id,h.run_id,p.at_ms,h.config.forecast_horizon_ms);
    bool(n.estimable,'estimable');
    for (const k of ['reserved_capacity','native_ready_capacity','work_requested_capacity','requested_capacity','approved_target','expected_connection_arrivals']) int(n[k],k);
    if (n.earliest_arrival_target_ms !== null) check(int(n.earliest_arrival_target_ms,'arrival target') > p.at_ms,'expired arrival target');
    for (const k of ['current_compute_work','forecast_queue_compute_work']) if (n[k] !== null) num(n[k],k);
    for (const k of ['demand_reasons','allocation_reasons']) check(list(n[k],k).every(x => typeof x === 'string'),'invalid reasons');
    list(n.additional_reservations,'reservations').forEach(placement);
    list(n.proposed_idle_release_ids,'release ids').forEach(x => int(x,'release id'));
    const candidateIds = new Set();
    for (const c of list(n.candidates,'candidates')) {
      int(c.capacity,'candidate capacity'); check(!candidateIds.has(c.capacity),'duplicate capacity'); candidateIds.add(c.capacity);
      list(c.retained_instance_ids,'retained ids').forEach(x => int(x,'retained id')); list(c.additions,'candidate additions').forEach(placement);
      measure(c.current_clearance_ms); measure(c.forecast_clearance_ms); measure(c.pressure);
    }
    check(!n.estimable || candidateIds.has(n.approved_target),'approved target has no estimate');
    for (const k of ['low_demand_since_ms','last_capacity_change_ms','unmet_since_ms']) {
      check(n.history && (n.history[k] === null || int(n.history[k],k) <= p.at_ms),'future control history');
    }
    for (const k of ['observed_idle_since_ms','queue_without_capacity_since_ms']) {
      if (n.history[k] !== undefined && n.history[k] !== null) check(int(n.history[k],k) <= p.at_ms,'future reclamation history');
    }
    if (n.timing?.new_instance_delay_ms !== null) int(n.timing?.new_instance_delay_ms,'startup delay');
    for (const t of list(n.timing?.starting,'starting estimates')) { int(t.instance_id,'starting instance'); int(t.estimated_ready_at_ms,'ready estimate'); }
    list(n.timing.assumed_draining_instance_ids,'assumed draining ids').forEach(x => int(x,'drain id'));
  }
  const deviceIds = new Set();
  for (const m of list(p.mobility,'mobility')) {
    str(m.device_id,'device id'); check(!deviceIds.has(m.device_id),'duplicate device'); deviceIds.add(m.device_id);
    forecast(m.forecast,'POSITION',m.device_id,h.run_id,p.at_ms,h.config.forecast_horizon_ms);
    const coverage = new Set();
    for (const s of list(m.coverage,'coverage signals')) {
      check(ids.has(s.service?.node_id) && !coverage.has(s.service.node_id),'invalid/duplicate coverage node');
      coverage.add(s.service.node_id); str(s.service.application_id,'coverage application');
      oneOf(s.geometry,['ENTER','LEAVE','STAY','OUTSIDE','UNCERTAIN','NOT_APPLICABLE'],'geometry');
      if (s.distance_at_target_meters !== null) num(s.distance_at_target_meters,'distance');
      if (s.boundary_clearance_meters !== null) check(Number.isFinite(s.boundary_clearance_meters),'invalid boundary clearance');
    }
    oneOf(m.connection_status,['ESTIMATED','NONE_COVERED','SERVICE_NOT_READY','UNKNOWN_COVERAGE','BOUNDARY','STALE_NODE_STATE','UNKNOWN_CONNECTION','FORECAST_UNAVAILABLE'],'connection status');
    oneOf(m.change,['CONNECT','SWITCH','STAY','DISCONNECT','NONE','UNKNOWN'],'connection change');
    if (m.estimated_connection !== null) check(m.connection_status === 'ESTIMATED' && ids.has(m.estimated_connection.node_id),'invalid estimated connection');
    if (m.connection_observation !== null) check(m.connection_observation.source_run_id === h.run_id
      && m.connection_observation.device_id === m.device_id && int(m.connection_observation.observed_at_ms,'connection time') <= p.at_ms,'invalid connection observation');
  }
}
function validateApplied(a, p, ids, decisions, receipts, nextEvent) {
  check(a.decision_id === p.decision_id && a.sequence === p.sequence && a.at_ms === p.at_ms,'execution does not match pending plan');
  exactSet(list(a.nodes,'actual nodes').map(n => n.node_id),ids,'actual node scope');
  a.nodes.forEach(n => snapshot(n,a.at_ms,ids));
  num(a.held_processing_per_ms,'held processing'); int(a.held_memory_bytes,'held memory'); bool(a.finished,'finished');
  const updated = new Set();
  for (const r of list(a.receipt_updates,'receipt updates')) {
    str(r.request_id,'request id'); check(!updated.has(r.request_id),'duplicate receipt update'); updated.add(r.request_id);
    check(r.run_id === a.run_id && ids.has(r.node_id) && decisions.get(r.decision_id) === r.requested_at_ms,'receipt identity/time differs');
    str(r.application_id,'receipt application'); int(r.host_index,'receipt host'); if (r.instance_id !== null) int(r.instance_id,'receipt instance');
    num(r.processing_per_ms,'receipt processing'); int(r.memory_bytes,'receipt memory'); oneOf(r.stage,STAGES,'receipt stage');
    bool(r.native_allocation_held,'held allocation'); bool(r.estimate_overdue,'overdue'); int(r.ideal_boot_processing_ms,'ideal boot');
    check(typeof r.failure === 'string','invalid failure');
    for (const k of ['startup_at_ms','ready_at_ms']) if (r[k] !== null) check(int(r[k],k) >= r.requested_at_ms && r[k] <= a.at_ms,'future receipt');
    if (r.estimated_ready_at_ms !== null) int(r.estimated_ready_at_ms,'estimated ready');
    let t = r.requested_at_ms;
    for (const x of list(r.transitions,'transitions')) { check(int(x.at_ms,'transition time') >= t && x.at_ms <= a.at_ms,'future/out of order transition'); t=x.at_ms; oneOf(x.stage,STAGES,'transition stage'); str(x.native_state,'native state'); }
    check(r.transitions.length > 0 && r.transitions.at(-1).stage === r.stage,'receipt stage differs');
    const old = receipts.get(r.request_id);
    if (old) {
      for (const k of ['run_id','decision_id','node_id','application_id','host_index','requested_at_ms','processing_per_ms','memory_bytes']) check(r[k] === old[k],'receipt identity changed');
      check(old.transitions.every((x,i) => JSON.stringify(x) === JSON.stringify(r.transitions[i])),'receipt history changed');
    }
    receipts.set(r.request_id,r);
  }
  for (const e of list(a.lifecycle_events,'lifecycle events')) {
    check(e.event_index === nextEvent++ && e.decision_id === a.decision_id && e.at_ms === a.at_ms && ids.has(e.node_id),'lifecycle event identity/order differs');
    int(e.instance_id,'event instance'); str(e.application_id,'event application'); oneOf(e.action,['DRAIN_REQUESTED','DRAIN_CANCELLED','RELEASED'],'lifecycle action');
  }
  return nextEvent;
}
function capacity(n) {
  const vms = n.applications.flatMap(a => a.instances), reserved = vms.filter(v => v.allocated !== null);
  return {reserved:reserved.length,nativeReady:reserved.filter(v => v.native_ready).length,
    draining:reserved.filter(v => v.draining).length,busy:reserved.filter(v => v.busy).length,
    dispatchableIdle:reserved.filter(v => v.native_ready && !v.busy && !v.draining && n.broker?.native_ready).length,
    processingPerMs:reserved.reduce((s,v) => s+v.allocated.processing_per_ms,0),memoryBytes:reserved.reduce((s,v) => s+v.allocated.memory_bytes,0)};
}
function signalSummary(mobility,node) {
  const nodeId=node.node_id;
  const counts = {enter:0,leave:0,stay:0,outside:0,uncertain:0,notApplicable:0}, targets = [];
  for (const m of mobility) {
    const s = m.coverage.find(s => s.service.node_id === nodeId);
    const map = {ENTER:'enter',LEAVE:'leave',STAY:'stay',OUTSIDE:'outside',UNCERTAIN:'uncertain',NOT_APPLICABLE:'notApplicable'};
    counts[node.coverage.kind==='NOT_APPLICABLE'?'notApplicable':s ? map[s.geometry] : 'uncertain']++;
    if (m.forecast.prediction) targets.push(m.forecast.prediction.target_ms);
  }
  const coverageStatus=node.coverage.kind==='NOT_APPLICABLE'?'NOT_APPLICABLE':counts.uncertain===mobility.length&&mobility.length>0?'UNAVAILABLE':counts.uncertain>0?'PARTIAL':'AVAILABLE';
  return {...counts,coverageStatus,totalDevices:mobility.length,targetFromMs:targets.length?Math.min(...targets):null,
    targetToMs:targets.length?Math.max(...targets):null,arrivingBytes:null,arrivingBytesStatus:'NOT_ESTIMATED'};
}
function chartPoint(p,a,nodeId) {
  return {atMs:p.at_ms,decisionId:p.decision_id,nodes:p.nodes.filter(n => nodeId === null || n.node_id === nodeId).map(n => {
    const actual=a.nodes.find(v=>v.node_id===n.node_id), forecast=n.workload_forecast.prediction;
    return {nodeId:n.node_id,queuedBytes:actual.queued_bytes,runningInputBytes:actual.running_input_bytes,
      completedInputBytes:actual.completed_input_bytes,capacity:capacity(actual),requestedCapacity:n.requested_capacity,
      approvedTarget:n.approved_target,forecastQueueBytes:forecast?.queued_bytes??null,forecastTargetMs:forecast?.target_ms??null,
      forecastStatus:n.workload_forecast.status,mobility:signalSummary(p.mobility,n.before)};
  })};
}

/** Reads sequentially with bounded memory. fromMs selects chart history; cutoffMs controls ALL observed values. */
function readCapacityControl(directory, options = {}) {
  const root=fs.realpathSync(directory), manifest=metadata(root,'multi-device.json'), summary=metadata(root,'capacity-control-summary.json');
  const runId=options.runId??manifest?.run_id??summary?.run_id; str(runId,'expected run id');
  for (const m of [manifest,summary]) if (m) check(m.run_id===runId,'run identity differs');
  const cutoff=options.cutoffMs??MAX_SAFE, from=options.fromMs??0, nodeId=options.nodeId??null, maxPoints=options.maxPoints??10000;
  int(cutoff,'cutoff'); int(from,'history start'); check(from<=cutoff,'history starts after cutoff');
  check(Number.isSafeInteger(maxPoints)&&maxPoints>=1&&maxPoints<=100000,'invalid history limit');
  const file=locate(root,FILE);
  if (!file) {
    check(manifest?.capacity_trace_schema_version===undefined&&summary?.trace_schema_version===undefined,'declared trace is missing');
    return {recordingStatus:'NOT_RECORDED',runId,latest:null,series:[],note:'This run did not record capacity decisions.'};
  }
  check(manifest?.capacity_control!==false,'native run contains controlled trace');
  if (manifest?.capacity_trace_schema_version!==undefined) check(manifest.capacity_trace_schema_version===1&&manifest.capacity_trace_file===FILE,'unsupported declared trace');
  let header=null, ids=null, pending=null, end=null, error=null, seenError=false, lastAt=-1, planned=0, applied=0, nextEvent=0;
  let latest=null, latestReceipts=[], receiptsObservedAtMs=null, seriesCount=0, cutApplied=0, cutFinished=false, lastFinished=false;
  const series=new Array(maxPoints), hash=crypto.createHash('sha256'), decisions=new Map(), receipts=new Map();
  for (const line of lines(file)) {
    check(!end,'data after completion marker');
    if (!line.terminated) break; // Interrupted final write is not a valid record or completion.
    let r; try { r=JSON.parse(line.text); } catch { throw new Error('Capacity control results: malformed complete record'); }
    finiteTree(r); check(r&&r.run_id===runId,'record run identity differs');
    if (!header) {
      check(r.type==='HEADER'&&r.schema_version===1&&r.mode==='predictive-capacity-v1','unsupported trace header');
      const scope=list(r.node_ids,'node scope'); check(scope.length>0&&scope.length===new Set(scope).size,'invalid node scope'); scope.forEach(id=>str(id,'node id'));
      ids=new Set(scope); check(nodeId===null||ids.has(nodeId),'selected node is absent');
      check(r.semantics?.workload==='PREDICTED_QUEUED_BYTES_NOT_ARRIVING_BYTES'&&r.semantics?.arriving_bytes==='NOT_ESTIMATED','unsupported semantics');
      check(r.config&&int(r.config.forecast_horizon_ms,'horizon')>0,'missing horizon'); num(r.config.processing_budget_per_ms,'budget'); int(r.config.memory_budget_bytes,'budget memory');
      const reclamationKeys=['idle_reclaim_after_ms','starvation_wait_ms'];
      const specified=reclamationKeys.filter(k=>r.config[k] !== undefined);
      check(specified.length===0 || specified.length===2,'incomplete reclamation configuration');
      specified.forEach(k=>int(r.config[k],k));
      header=r;
    } else if (r.type==='PLAN') {
      check(!pending&&!seenError,'plan after incomplete decision/error'); validatePlan(r,header,ids,planned,lastAt);
      pending=r; lastAt=r.at_ms; decisions.set(r.decision_id,r.at_ms); planned++;
      if (r.at_ms<=cutoff) latest={plan:r,applied:null};
    } else if (r.type==='APPLIED') {
      check(pending&&!seenError,'execution without plan'); nextEvent=validateApplied(r,pending,ids,decisions,receipts,nextEvent);
      if (r.at_ms<=cutoff) {
        latest={plan:pending,applied:r}; cutApplied++; cutFinished=r.finished;
        latestReceipts=[...receipts.values()].filter(x=>nodeId===null||x.node_id===nodeId); receiptsObservedAtMs=r.at_ms;
        if (r.at_ms>=from) series[seriesCount++%maxPoints]=chartPoint(pending,r,nodeId);
      }
      pending=null; applied++; lastFinished=r.finished;
    } else if (r.type==='ERROR') {
      check(!seenError&&int(r.at_ms,'error time')>=lastAt&&r.pending_decision_id===(pending?.decision_id??null),'error identity/time differs');
      str(r.error_type,'error type'); seenError=true; if (r.at_ms<=cutoff) error=r;
    } else if (r.type==='END') {
      check(!pending&&!seenError&&r.finished===true&&r.planned_count===planned&&r.applied_count===applied
        &&int(r.at_ms,'end time')>=lastAt&&r.content_sha256===hash.digest('hex'),'completion count/checksum differs');
      check(applied>0&&lastFinished,'completion without settled execution'); end=r; continue;
    } else check(false,'unknown record type');
    hash.update(line.raw);
  }
  check(header,'missing trace header');
  if (end&&summary) check(summary.finished===true&&summary.decisions===applied&&summary.trace_schema_version===1&&summary.trace_file===FILE,'completion summary differs');
  if (latest&&nodeId!==null) latest={plan:{...latest.plan,nodes:latest.plan.nodes.filter(n=>n.node_id===nodeId)},
    applied:latest.applied?{...latest.applied,nodes:latest.applied.nodes.filter(n=>n.node_id===nodeId),
      receipt_updates:latest.applied.receipt_updates.filter(r=>r.node_id===nodeId),lifecycle_events:latest.applied.lifecycle_events.filter(e=>e.node_id===nodeId)}:null};
  const length=Math.min(seriesCount,maxPoints), offset=seriesCount>maxPoints?seriesCount%maxPoints:0;
  return {recordingStatus:end?'COMPLETE':'INCOMPLETE',runId,runStatus:manifest?.status??null,header,cutoffMs:cutoff,
    selectedNodeId:nodeId,latest,receipts:latestReceipts,receiptsObservedAtMs,error,appliedDecisionsAtCutoff:cutApplied,controlFinishedAtCutoff:cutFinished,
    series:Array.from({length},(_,i)=>series[(offset+i)%maxPoints]),seriesTruncated:seriesCount>maxPoints,
    note:'Forecasts use their own target times. Arriving bytes are not estimated. Completion status describes the recording, not an earlier replay frame.'};
}
module.exports={readCapacityControl,FILE};
if (require.main===module) {
  try {
    const data=readCapacityControl(process.argv[2],{runId:process.argv[3]});
    console.log(JSON.stringify({status:data.recordingStatus,runId:data.runId,decisions:data.appliedDecisionsAtCutoff??0,
      lastDecisionMs:data.latest?.plan.at_ms??null,controlFinished:data.controlFinishedAtCutoff??false},null,2));
  } catch (e) { console.error(e.message); process.exitCode=1; }
}

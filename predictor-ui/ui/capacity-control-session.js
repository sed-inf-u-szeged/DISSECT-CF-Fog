'use strict';
// Read-only replay projection. Validation stays in the S08a reader; no policy is run here.
const fs = require('node:fs');
const path = require('node:path');
const {readCapacityControl, FILE} = require('./capacity-control-results');
const {RecordedControlCharts, upperBound} = require('./capacity-chart-window');
const MAX_LINE = 16 * 1024 ** 2;
function fingerprint(root) {
  return [FILE, 'multi-device.json', 'capacity-control-summary.json', 'task_events.jsonl'].map(name => {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) return name + ':missing';
    const s = fs.statSync(file, {bigint:true});
    return [fs.realpathSync(file), s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
  }).join('|');
}
function* records(file) {
  const fd = fs.openSync(file, 'r'); let pending = Buffer.alloc(0), offset = 0;
  try {
    const buffer = Buffer.alloc(256 * 1024); let size;
    while ((size = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      pending = Buffer.concat([pending, buffer.subarray(0,size)]);
      let start = 0, end;
      while ((end = pending.indexOf(10,start)) !== -1) {
        if (end-start+1 > MAX_LINE) throw new Error('Capacity record is too large');
        const raw = pending.subarray(start,end+1);
        yield {offset:offset+start, length:raw.length, value:JSON.parse(raw.toString('utf8'))};
        start = end+1;
      }
      offset += start; pending = Buffer.from(pending.subarray(start));
      if (pending.length > MAX_LINE) throw new Error('Capacity record is too large');
    }
    // A partial final write was also ignored by the validator.
  } finally { fs.closeSync(fd); }
}
function capacity(node) {
  const all = node.applications.flatMap(a=>a.instances).filter(v=>v.allocated !== null);
  return {reserved:all.length, ready:all.filter(v=>v.native_ready && !v.draining).length,
    notReady:all.filter(v=>!v.native_ready && !v.draining).length, draining:all.filter(v=>v.draining).length,
    busy:all.filter(v=>v.busy).length, brokerReady:node.broker?.native_ready === true,
    cores:all.reduce((s,v)=>s+v.allocated.cpu_count,0), memoryBytes:all.reduce((s,v)=>s+v.allocated.memory_bytes,0),
    processingPerMs:all.reduce((s,v)=>s+(v.allocated.processing_per_ms??0),0)};
}
function observed(node) {
  return {atMs:node.observed_at_ms, queuedBytes:node.queued_bytes, runningTasks:node.running_tasks,
    runningBytes:node.running_input_bytes, completedTasks:node.completed_tasks,
    completedBytes:node.completed_input_bytes, capacity:capacity(node)};
}
function measuredProgress(task, observedAt) {
  const initial = task.initial_compute_work, remaining = task.remaining_compute_work;
  const checkpoint = task.accounted_at_ms;
  if (!Number.isFinite(initial) || initial <= 0 || !Number.isFinite(remaining) ||
      remaining < 0 || remaining > initial || !Number.isSafeInteger(checkpoint) ||
      checkpoint < task.started_at_ms || checkpoint > observedAt) return null;
  return (initial - remaining) / initial;
}

// Keep one final observation per displaced task. A different task or an idle VM
// establishes that the old task left this VM, but does not prove completion.
function vmKey(node, application, instance) { return JSON.stringify([node, application, instance]); }
function taskKey(service, vm, start, bytes) { return JSON.stringify([service,String(vm),start,bytes]); }
function recordTaskChanges(node, activeByNode, changes, observedTasks) {
  const previous = activeByNode.get(node.node_id) ?? new Map();
  const active = new Map();
  for (const app of node.applications) {
    for (const vm of app.instances) {
      if (!vm.task) continue;
      const key = vmKey(node.node_id, app.application_id, vm.instance_id);
      const last=previous.get(key)?.task;
      if (observedTasks && (last?.started_at_ms !== vm.task.started_at_ms || last?.input_bytes !== vm.task.input_bytes))
        observedTasks.add(taskKey(node.node_id+'/'+app.application_id, vm.instance_id, vm.task.started_at_ms, vm.task.input_bytes));
      active.set(key, {task:vm.task, seenAt:node.observed_at_ms});
    }
  }
  for (const [key, seen] of previous) {
    const task = seen.task, next = active.get(key)?.task;
    if (next && task.started_at_ms === next.started_at_ms && task.input_bytes === next.input_bytes) continue;
    if (!changes.has(key)) changes.set(key, []);
    changes.get(key).push({atMs:node.observed_at_ms, startedAtMs:task.started_at_ms, inputBytes:task.input_bytes,
      lastSeenAtMs:seen.seenAt, progress:measuredProgress(task, seen.seenAt)});
  }
  activeByNode.set(node.node_id, active);
}

// An optional simulator task journal links the two events by task ID. A change
// in node-level totals cannot establish completion on a specific VM.
function taskCompletions(file, runId, observedTasks) {
  const completed = new Map(), pending = new Map();
  if (!observedTasks?.size) return completed;
  try {
    let lastTime = -1;
    for (const {value:r} of records(file)) {
      if (r.schema_version!==1 || r.run_id!==runId || !Number.isSafeInteger(r.time_ms) || r.time_ms<lastTime) return new Map();
      lastTime=r.time_ms;
      if (typeof r.task_id!=='string' || typeof r.service_id!=='string') continue;
      if (r.event==='TASK_STARTED') {
        const key=taskKey(r.service_id,r.vm_id,r.time_ms,r.bytes);
        if (pending.has(r.task_id)) return new Map();
        if (observedTasks.has(key)) pending.set(r.task_id,{key,service:r.service_id,bytes:r.bytes});
      } else if (r.event==='TASK_COMPLETED') {
        const start=pending.get(r.task_id);
        if (!start) continue;
        if (r.service_id!==start.service || r.bytes!==start.bytes || completed.has(start.key)) return new Map();
        completed.set(start.key,r.time_ms);
        pending.delete(r.task_id);
      }
    }
  } catch { return new Map(); }
  return completed;
}

function execution(node, changes, untilMs = null, completions, cutoff = node.observed_at_ms) {
  const resources=r=>r?{cores:r.cpu_count,memoryBytes:r.memory_bytes,processingPerMs:r.processing_per_ms}:null;
  const vm=(v,applicationId)=>{
    const t=v.task;
    const history=changes?.get(vmKey(node.node_id,applicationId,v.instance_id));
    const previous=history ? history[upperBound(history,node.observed_at_ms)-1] : undefined;
    function completedAt(start,bytes) {
      if (!completions?.size) return null;
      const end=completions.get(taskKey(node.node_id+'/'+applicationId,v.instance_id,start,bytes));
      return end!=null && end<=cutoff ? end : null;
    }
    const previousTask=previous ? {...previous,completedAtMs:completedAt(previous.startedAtMs,previous.inputBytes)} : undefined;
    return {id:v.instance_id,applicationId,hostIndex:v.host_index,state:v.state,ready:v.native_ready,
      busy:v.busy,draining:v.draining,allocated:resources(v.allocated),previousTask,
      task:t?{inputBytes:t.input_bytes,startedAtMs:t.started_at_ms,initialWork:t.initial_compute_work,remainingWork:t.remaining_compute_work,
        accountedAtMs:t.accounted_at_ms,registered:t.registered,progress:measuredProgress(t,node.observed_at_ms),
        completedAtMs:completedAt(t.started_at_ms,t.input_bytes)}:null};
  };
  return {atMs:node.observed_at_ms,untilMs,remainingWork:node.remaining_compute_work,
    hosts:node.hosts.map(h=>({index:h.index,state:h.state,total:resources(h.total),free:resources(h.free),
      available:resources(h.available_including_reservations)})),
    instances:node.applications.flatMap(a=>a.instances.map(v=>vm(v,a.application_id))),
    broker:node.broker?vm(node.broker,'Broker'):null};
}
function forecast(value, cutoff) {
  const p=value.prediction;
  return {status:value.status, current:!!p && p.target_ms>cutoff, model:p?.model??null, version:p?.model_version??null,
    predictedPosition:p?.predicted_position??null, observedPosition:p?.observed_position??null, publishedAtMs:p?.published_at_ms??null, originMs:p?.origin_ms??null, selectedAtMs:p?.selected_at_ms??null, targetMs:p?.target_ms??null,
    queuedBytes:p?.queued_bytes??null, preference:value.control_preference??null, selectionReason:value.selection_reason??null,
    derivation:p?.derivation??null, sourceTargetMs:p?.source_target_ms??null};
}
// Only forecasts actually available to the saved decision qualify for this navigation shortcut.
function currentForecast(input, atMs) {
  const p=input?.prediction;
  return input?.status==='AVAILABLE' && !!p && p.origin_ms<=atMs && p.selected_at_ms<=atMs && p.target_ms>atMs;
}
function mobility(plan, node, cutoff, includeRows=true) {
  const counts={ENTER:0,LEAVE:0,STAY:0,OUTSIDE:0,UNCERTAIN:0,NOT_APPLICABLE:0};
  const rows=[]; let currentCount=0, connectionArrivals=0, from=null, to=null;
  for(const m of plan.mobility) {
    const f=forecast(m.forecast,cutoff), s=m.coverage.find(s=>s.service.node_id===node.node_id);
    const geometry=node.before.coverage.kind==='NOT_APPLICABLE'?'NOT_APPLICABLE':s?.geometry??'UNCERTAIN';
    counts[geometry]++;
    if(f.current) currentCount++;
    if(f.targetMs!==null) { from=from===null?f.targetMs:Math.min(from,f.targetMs); to=to===null?f.targetMs:Math.max(to,f.targetMs); }
    const arriving=m.connection_status==='ESTIMATED' && ['CONNECT','SWITCH'].includes(m.change)
      && m.estimated_connection?.node_id===node.node_id;
    if(arriving)connectionArrivals++;
    if(includeRows)rows.push({deviceId:m.device_id,geometry,forecast:f,connectionChange:m.change,
      connectionArrival:arriving,connectionStatus:m.connection_status});
  }
  return {counts,total:plan.mobility.length,currentCount,connectionArrivals,
    expectedConnectionArrivals:node.expected_connection_arrivals,targetFromMs:from,targetToMs:to,
    coverageKind:node.before.coverage.kind,radiusMeters:node.before.coverage.radius_meters,
    rows,rowsTruncated:rows.length<plan.mobility.length};
}
class CapacityControlSession {
  constructor(directory,runId) {
    this.root=fs.realpathSync(directory); this.runId=runId;
    const before=fingerprint(this.root);
    this.validation=readCapacityControl(this.root,{runId,maxPoints:1});
    this.file=path.join(this.root,FILE); this.entries=[]; this.series=new Map(); this.error=null;
    this.charts=new RecordedControlCharts();
    this.taskChanges=new Map();
    const journal=path.join(this.root,'task_events.jsonl');
    const observedTasks=fs.existsSync(journal)?new Set():null;
    this.changes=new Map(); this.lastChangeKeys=new Map(); this.forecastDecisions=new Map();
    if(this.validation.recordingStatus!=='NOT_RECORDED') {
      let pending=null, pendingPlan=null, points=0;
      const activeTasks=new Map();
      for(const row of records(this.file)) {
        const r=row.value;
        if(r.type==='PLAN') {
          pendingPlan=r;
          this.charts.addPlan(r);
          pending={atMs:r.at_ms,plan:{offset:row.offset,length:row.length},applied:null};
          this.entries.push(pending);
        } else if(r.type==='APPLIED') {
          if(!pending || pending.atMs!==r.at_ms)throw new Error('Capacity trace changed while opening');
          pending.applied={offset:row.offset,length:row.length};
          const plan=pendingPlan;
          const hasMobility=!plan.sampling_ended && !r.finished && plan.mobility.some(m=>currentForecast(m.forecast,r.at_ms));
          for(const n of r.nodes) {
            recordTaskChanges(n,activeTasks,this.taskChanges,observedTasks);
            const p=plan.nodes.find(p=>p.node_id===n.node_id);
            if(hasMobility && currentForecast(p.workload_forecast,r.at_ms)) {
              if(!this.forecastDecisions.has(n.node_id))this.forecastDecisions.set(n.node_id,[]);
              this.forecastDecisions.get(n.node_id).push({atMs:r.at_ms});
            }
            if(!this.series.has(n.node_id))this.series.set(n.node_id,[]);
            this.series.get(n.node_id).push({...observed(n),requested:p.requested_capacity,approved:p.approved_target});
            const models=[...new Set(plan.mobility.map(m=>{
              const f=m.forecast.prediction;return f?f.model+(f.model_version?' '+f.model_version:''):'Unavailable';
            }))].sort().join(' / ')||'Unavailable';
            const wf=p.workload_forecast.prediction;
            const change={atMs:r.at_ms,decisionId:plan.decision_id,mobilityModel:models,
              workloadModel:wf?wf.model+(wf.model_version?' '+wf.model_version:''):p.workload_forecast.status,
              requested:p.requested_capacity,approved:p.approved_target,ready:capacity(n).ready,
              actions:(r.lifecycle_events??[]).filter(e=>e.node_id===n.node_id).map(e=>e.action),
              reasons:[...p.demand_reasons,...p.allocation_reasons]};
            const key=JSON.stringify([change.mobilityModel,change.workloadModel,change.requested,change.approved,change.ready,change.reasons]);
            if(key!==this.lastChangeKeys.get(n.node_id)||change.actions.length) {
              if(!this.changes.has(n.node_id))this.changes.set(n.node_id,[]);
              this.changes.get(n.node_id).push(change);this.lastChangeKeys.set(n.node_id,key);
            }
            if(++points>2000000)throw new Error('Capacity history exceeds the display index limit (2 million node samples)');
          }
          pending=null; pendingPlan=null;
        } else if(r.type==='ERROR')this.error=r;
      }
    }
    this.completions=taskCompletions(journal,runId,observedTasks);
    this.fingerprint=fingerprint(this.root);
    if(before!==this.fingerprint)throw new Error('Capacity recording changed while opening; reopen the result');
  }
  read(ref) {
    const fd=fs.openSync(this.file,'r'), buf=Buffer.alloc(ref.length);
    try { if(fs.readSync(fd,buf,0,buf.length,ref.offset)!==buf.length)throw new Error('Incomplete capacity record'); }
    finally {fs.closeSync(fd);}
    return JSON.parse(buf.toString('utf8'));
  }
  query(request) {
    if(request.runId!==this.runId)throw new Error('Capacity run identity differs');
    const cutoff=request.cutoffMs, history=request.historyMs;
    if(!Number.isSafeInteger(cutoff)||cutoff<0||!Number.isSafeInteger(history)||history<0)
      throw new Error('Invalid capacity replay time');
    if(fingerprint(this.root)!==this.fingerprint)throw new Error('Capacity recording changed; reopen the result');
    const base={runId:this.runId,nodeId:request.nodeId,cutoffMs:cutoff,
      recordingStatus:this.validation.recordingStatus,latest:null,series:[],historyTruncated:false,lastForecastDecisionMs:null};
    if(base.recordingStatus==='NOT_RECORDED')return base;
    const h=this.validation.header;
    if(!h.node_ids.includes(request.nodeId))return {...base,recordingStatus:'NODE_NOT_RECORDED'};
    if(request.includeChartWindow === true) base.chartWindow=this.charts.window(request.nodeId,cutoff,this.series);
    const index=upperBound(this.entries,cutoff)-1;
    const forecastDecisions=this.forecastDecisions.get(request.nodeId)??[];
    base.lastForecastDecisionMs=forecastDecisions[upperBound(forecastDecisions,cutoff)-1]?.atMs??null;
    const all=this.series.get(request.nodeId)??[], end=upperBound(all,cutoff);
    const start=history===0?0:upperBound(all,Math.max(0,cutoff-history)-1);
    const shownStart=Math.max(start,end-3000);
    base.series=all.slice(shownStart,end); base.historyTruncated=shownStart>start;
    base.config={maxInstances:h.config.max_instances_per_node,horizonMs:h.config.forecast_horizon_ms,
      clearanceTargetMs:h.config.clearance_target_ms};
    const changes=this.changes.get(request.nodeId)??[], changeEnd=upperBound(changes,cutoff);
    const changeStart=history===0?0:upperBound(changes,Math.max(0,cutoff-history)-1);
    base.changes=changes.slice(Math.max(changeStart,changeEnd-100),changeEnd).reverse();
    base.changesTruncated=changeEnd-changeStart>100;
    base.budget = {processingLimit:h.config.processing_budget_per_ms, memoryLimitBytes:h.config.memory_budget_bytes,
      processingUsed:null, memoryUsedBytes:null, memoryCommittedBytes:null};
    if(index<0)return base;
    const entry=this.entries[index], p=this.read(entry.plan), a=entry.applied?this.read(entry.applied):null;
    // All nodes use the same validated decision boundary. Never fill missing execution with zeros.
    base.overview=p.nodes.map(n=>{
      const actual=a?.nodes.find(v=>v.node_id===n.node_id), wf=forecast(n.workload_forecast,cutoff);
      return {nodeId:n.node_id,atMs:p.at_ms,applied:!!actual,observation:actual?observed(actual):null,
        vmSizesBytes:[...new Set(n.before.applications
          .map(app=>app.instance_spec?.memory_bytes).filter(bytes=>bytes != null))].sort((a,b)=>a-b),
        hostReservationBytes:actual ? actual.hosts.reduce((sum,h)=>
          sum+h.available_including_reservations.memory_bytes-h.free.memory_bytes,0) : null,
        requested:n.requested_capacity,approved:n.approved_target,workload:wf,
        expectedArrivals:n.expected_connection_arrivals,mobility:mobility(p,n,cutoff,false)};
    });
    if (a) {
      // The executor's total includes host reservations waiting to attach to a VM.
      // An approved target alone does not reserve memory or establish a running task.
      base.budget.memoryCommittedBytes = a.held_memory_bytes;
      base.budget.memoryUsedBytes = base.overview.reduce((sum,row)=>sum+row.observation.capacity.memoryBytes,0);
      base.budget.processingUsed = base.overview.reduce((sum,row)=>sum+row.observation.capacity.processingPerMs,0);
    }
    const n=p.nodes.find(n=>n.node_id===request.nodeId), actual=a?.nodes.find(n=>n.node_id===request.nodeId);
    const candidate=n.candidates.find(c=>c.capacity===n.approved_target);
    const prior=all[upperBound(all,p.at_ms-1)-1];
    base.latest={atMs:p.at_ms,decisionId:p.decision_id,applied:!!a,finished:a?.finished??false,
      execution:actual?execution(actual,this.taskChanges,a.finished?null:this.entries[index+1]?.atMs??null,this.completions,cutoff):null,
      samplingEnded:p.sampling_ended,producersSettled:p.producers_settled,
      terminalNode:p.terminal_quiet_nodes.includes(request.nodeId),
      before:observed(n.before),actual:actual?observed(actual):null,
      requested:n.requested_capacity,approved:n.approved_target,estimable:n.estimable,
      workRequested:n.work_requested_capacity ?? null,
      previousDecision:prior?{atMs:prior.atMs,requested:prior.requested,approved:prior.approved,ready:prior.capacity.ready}:null,
      candidates:n.candidates.map(c=>({capacity:c.capacity,current:c.current_clearance_ms,forecast:c.forecast_clearance_ms})),
      workload:forecast(n.workload_forecast,cutoff),mobility:mobility(p,n,cutoff),
      demandReasons:n.demand_reasons,allocationReasons:n.allocation_reasons,
      clearance:candidate?{current:candidate.current_clearance_ms,forecast:candidate.forecast_clearance_ms}:null,
      events:(a?.lifecycle_events??[]).filter(e=>e.node_id===request.nodeId),
      error:this.error && this.error.at_ms<=cutoff?this.error.error_type:null};
    if(fingerprint(this.root)!==this.fingerprint)throw new Error('Capacity recording changed during replay');
    return base;
  }
}
module.exports={CapacityControlSession,capacity,execution,upperBound};

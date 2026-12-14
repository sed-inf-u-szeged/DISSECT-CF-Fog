'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {readCapacityControl,FILE}=require('../capacity-control-results');
const fixtures=process.env.BALANCE_TRACE_CONTRACT_DIR||path.resolve(__dirname,'../../../simulator/target/capacity-trace-contract');
const RUN='s08a-contract';
function fixture(name='complete'){return path.join(fixtures,name);}
function rows(name='complete'){return fs.readFileSync(path.join(fixture(name),FILE),'utf8').trimEnd().split('\n').map(JSON.parse);}
function read(name='complete',options={}){return readCapacityControl(fixture(name),{runId:RUN,...options});}
function copy(name,run){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'s08a-reader-'));try{if(name)fs.copyFileSync(path.join(fixture(name),FILE),path.join(dir,FILE));return run(dir);}finally{fs.rmSync(dir,{recursive:true,force:true});}}
function rewrite(dir,values){
  const index=values.findIndex(v=>v.type==='END');
  if(index>=0)values[index].content_sha256=crypto.createHash('sha256').update(values.slice(0,index).map(v=>JSON.stringify(v)+'\n').join('')).digest('hex');
  fs.writeFileSync(path.join(dir,FILE),values.map(v=>JSON.stringify(v)+'\n').join(''));
}
function extendedFixture(){
  const v=rows('mobility');v[0].config.forecast_horizon_ms=180000;
  const plan=v.find(x=>x.type==='PLAN'),p=plan.mobility[0].forecast.prediction;
  p.source_target_ms=p.origin_ms+60000;p.target_ms=p.origin_ms+180000;
  p.derivation='LINEAR_DISPLACEMENT_EXTENSION';p.source_predicted_position={};
  for(const axis of ['latitude','longitude'])p.source_predicted_position[axis]=p.observed_position[axis]+(p.predicted_position[axis]-p.observed_position[axis])/3;
  plan.nodes[0].earliest_arrival_target_ms=p.target_ms;
  return v;
}
test('derived control position retains native source and longer target',()=>copy('mobility',dir=>{
  const v=extendedFixture();rewrite(dir,v);const r=readCapacityControl(dir,{runId:RUN});
  const p=r.latest.plan.mobility[0].forecast.prediction;
  assert.equal(p.target_ms-p.origin_ms,180000);assert.equal(p.source_target_ms-p.origin_ms,60000);
  assert.equal(p.derivation,'LINEAR_DISPLACEMENT_EXTENSION');
}));
test('derived control position cannot silently change its source',()=>copy('mobility',dir=>{
  const v=extendedFixture();v.find(x=>x.type==='PLAN').mobility[0].forecast.prediction.source_predicted_position.latitude+=.01;
  rewrite(dir,v);assert.throws(()=>readCapacityControl(dir,{runId:RUN}),/extension differs from source/);
}));
test('derived control position rejects unsupported source horizon',()=>copy('mobility',dir=>{
  const v=extendedFixture();v.find(x=>x.type==='PLAN').mobility[0].forecast.prediction.source_target_ms+=60000;
  rewrite(dir,v);assert.throws(()=>readCapacityControl(dir,{runId:RUN}),/invalid source horizon/);
}));
test('reads actual Java native-task journal through final release',()=>{
  const r=read();assert.equal(r.recordingStatus,'COMPLETE');assert.equal(r.controlFinishedAtCutoff,true);
  assert.ok(r.appliedDecisionsAtCutoff>10);assert.equal(r.latest.applied.held_memory_bytes,0);
  assert.equal(r.latest.applied.nodes[0].completed_input_bytes,15360);assert.equal(r.series.at(-1).nodes[0].capacity.reserved,0);
});
test('legacy results have no fabricated capacity history',()=>copy(null,dir=>{
  const r=readCapacityControl(dir,{runId:RUN});assert.equal(r.recordingStatus,'NOT_RECORDED');assert.equal(r.latest,null);assert.deepEqual(r.series,[]);
}));
test('declared new recording missing is an error',()=>copy(null,dir=>{
  fs.writeFileSync(path.join(dir,'multi-device.json'),JSON.stringify({run_id:RUN,capacity_control:true,capacity_trace_schema_version:1,capacity_trace_file:FILE}));
  assert.throws(()=>readCapacityControl(dir),/declared trace is missing/);
}));
test('cutoff excludes later readiness and successful settlement',()=>{
  const early=rows().find(v=>v.type==='APPLIED'&&v.receipt_updates.some(r=>r.stage==='STARTING'||r.stage==='IMAGE_TRANSFER'));
  assert.ok(early);const r=read('complete',{cutoffMs:early.at_ms});
  assert.equal(r.controlFinishedAtCutoff,false);assert.equal(r.latest.plan.at_ms,early.at_ms);
  assert.ok(r.series.every(p=>p.atMs<=early.at_ms));assert.ok(r.receipts.every(x=>x.ready_at_ms===null||x.ready_at_ms<=early.at_ms));
  assert.ok(r.receipts.some(x=>x.ready_at_ms===null&&x.estimated_ready_at_ms>early.at_ms));
  assert.ok(r.receipts.every(x=>x.transitions.every(t=>t.at_ms<=early.at_ms)));
});
test('before first decision there is no invented snapshot',()=>{
  const first=rows('mobility').find(r=>r.type==='PLAN');const r=read('mobility',{cutoffMs:first.at_ms-1});
  assert.equal(r.latest,null);assert.deepEqual(r.series,[]);assert.deepEqual(r.receipts,[]);assert.equal(r.receiptsObservedAtMs,null);
});
test('selected node and UTF-8 identity are retained',()=>{
  const r=read('mobility',{nodeId:'Dű节点'});assert.equal(r.latest.plan.nodes.length,1);assert.equal(r.series[0].nodes[0].nodeId,'Dű节点');
  assert.throws(()=>read('mobility',{nodeId:'one'}),/selected node is absent/);
});
test('coverage counts have their own targets and no invented arriving bytes',()=>{
  const r=read('mobility');const m=r.series[0].nodes[0].mobility;
  assert.equal(m.enter,1);assert.equal(m.leave,1);assert.equal(m.totalDevices,2);assert.equal(m.uncertain,0);
  assert.ok(m.targetToMs>m.targetFromMs);assert.equal(m.arrivingBytes,null);assert.equal(m.arrivingBytesStatus,'NOT_ESTIMATED');
  assert.equal(r.series[0].nodes[0].forecastQueueBytes,0);
});
test('warming-up forecasts preserve unknown values instead of zero',()=>{
  const n=read('unknown').series[0].nodes[0];assert.equal(n.forecastQueueBytes,null);assert.equal(n.forecastStatus,'WARMING_UP');
  assert.equal(n.mobility.uncertain,1);assert.equal(n.mobility.enter,0);
  assert.equal(n.mobility.coverageStatus,'UNAVAILABLE');
});
test('future model selection is recorded as rejected without future values',()=>{
  const n=read('future-rejected').series[0].nodes[0];assert.equal(n.forecastStatus,'AFTER_CUTOFF');assert.equal(n.forecastQueueBytes,null);
});
test('chart history limit is explicit and retains recent real points',()=>{
  const all=read(),r=read('complete',{maxPoints:3});assert.equal(r.series.length,3);assert.equal(r.seriesTruncated,true);
  assert.deepEqual(r.series,all.series.slice(-3));
  const time=all.series.at(-2).atMs;const cut=read('complete',{fromMs:time,cutoffMs:time});assert.equal(cut.series.length,1);assert.equal(cut.series[0].atMs,time);
});
test('interrupted native execution retains unconfirmed plan and error',()=>{
  const r=read('failed');assert.equal(r.recordingStatus,'INCOMPLETE');assert.ok(r.latest.plan);assert.equal(r.latest.applied,null);
  assert.match(r.error.message,/injected interruption/);assert.equal(r.controlFinishedAtCutoff,false);assert.deepEqual(r.series,[]);
});
test('closing without completion remains incomplete',()=>{
  const r=read('incomplete');assert.equal(r.recordingStatus,'INCOMPLETE');assert.equal(r.controlFinishedAtCutoff,false);assert.equal(r.appliedDecisionsAtCutoff,1);
});
test('unterminated final write never counts as completed',()=>copy('complete',dir=>{
  const file=path.join(dir,FILE);fs.writeFileSync(file,fs.readFileSync(file).subarray(0,-1));
  assert.equal(readCapacityControl(dir,{runId:RUN}).recordingStatus,'INCOMPLETE');
}));
test('malformed complete record is rejected',()=>copy('incomplete',dir=>{
  fs.appendFileSync(path.join(dir,FILE),'{bad json}\n');assert.throws(()=>readCapacityControl(dir,{runId:RUN}),/malformed complete record/);
}));
test('checksum catches a changed but otherwise valid scalar',()=>copy('complete',dir=>{
  const file=path.join(dir,FILE),values=rows();values[1].nodes[0].before.completed_input_bytes++;
  fs.writeFileSync(file,values.map(v=>JSON.stringify(v)+'\n').join(''));
  assert.throws(()=>readCapacityControl(dir,{runId:RUN}),/checksum/);
}));
test('future actual readiness is rejected even with a recomputed checksum',()=>copy('complete',dir=>{
  const v=rows(),r=v.find(v=>v.type==='APPLIED'&&v.receipt_updates.length);r.receipt_updates[0].ready_at_ms=r.at_ms+100000;
  rewrite(dir,v);assert.throws(()=>readCapacityControl(dir,{runId:RUN}),/future receipt/);
}));
test('mixed run identity is rejected',()=>copy('complete',dir=>{
  const v=rows();v[1].run_id='other-run';rewrite(dir,v);assert.throws(()=>readCapacityControl(dir,{runId:RUN}),/run identity/);
}));
test('unsupported schema is rejected',()=>copy('complete',dir=>{
  const v=rows();v[0].schema_version=2;rewrite(dir,v);assert.throws(()=>readCapacityControl(dir,{runId:RUN}),/unsupported trace header/);
}));
test('duplicate node cannot double count capacity',()=>copy('complete',dir=>{
  const v=rows();v[1].nodes.push(structuredClone(v[1].nodes[0]));rewrite(dir,v);assert.throws(()=>readCapacityControl(dir,{runId:RUN}),/node scope/);
}));
test('applied record without its plan is rejected',()=>copy('complete',dir=>{
  const v=rows();v.splice(1,1);rewrite(dir,v);assert.throws(()=>readCapacityControl(dir,{runId:RUN}),/execution without plan/);
}));
test('successful footer cannot replace unfinished execution',()=>copy('complete',dir=>{
  const v=rows();v.filter(x=>x.type==='APPLIED').at(-1).finished=false;rewrite(dir,v);
  assert.throws(()=>readCapacityControl(dir,{runId:RUN}),/without settled execution/);
}));
test('external summary count must match trace',()=>copy('complete',dir=>{
  fs.writeFileSync(path.join(dir,'capacity-control-summary.json'),JSON.stringify({run_id:RUN,finished:true,decisions:0,trace_schema_version:1,trace_file:FILE}));
  assert.throws(()=>readCapacityControl(dir,{runId:RUN}),/completion summary differs/);
}));
test('unapproved trace filename is rejected',()=>copy('complete',dir=>{
  fs.writeFileSync(path.join(dir,'multi-device.json'),JSON.stringify({run_id:RUN,capacity_control:true,capacity_trace_schema_version:1,capacity_trace_file:'../other.jsonl'}));
  assert.throws(()=>readCapacityControl(dir),/unsupported declared trace/);
}));
test('native mode cannot silently claim controlled records',()=>copy('complete',dir=>{
  fs.writeFileSync(path.join(dir,'multi-device.json'),JSON.stringify({run_id:RUN,capacity_control:false}));
  assert.throws(()=>readCapacityControl(dir),/native run contains controlled trace/);
}));
test('real drain cancellation separates old intent from actual state',()=>{
  const r=read('drain-cancel'),n=r.latest.plan.nodes[0];
  assert.equal(n.before.applications[0].instances[0].draining,true);assert.equal(r.latest.applied.nodes[0].applications[0].instances[0].draining,false);
  assert.ok(r.latest.applied.lifecycle_events.some(e=>e.action==='DRAIN_CANCELLED'));
});
test('reader leaves result bytes unchanged',()=>{
  const file=path.join(fixture(),FILE),before=fs.readFileSync(file);read();assert.deepEqual(fs.readFileSync(file),before);
});
test('nodes without direct device coverage show not-applicable instead of no arrivals',()=>copy('unknown',dir=>{
  const v=rows('unknown');
  for(const n of [v.find(x=>x.type==='PLAN').nodes[0].before,v.find(x=>x.type==='APPLIED').nodes[0]]) {
    n.coverage={kind:'NOT_APPLICABLE',radius_meters:null};n.applications[0].accepts_device_data=false;
  }
  rewrite(dir,v);const m=readCapacityControl(dir,{runId:RUN}).series[0].nodes[0].mobility;
  assert.equal(m.coverageStatus,'NOT_APPLICABLE');assert.equal(m.notApplicable,1);assert.equal(m.uncertain,0);
}));

test('additive reclamation settings and history remain readable',()=>copy('complete',dir=>{
  const v=rows();v[0].config.idle_reclaim_after_ms=300000;v[0].config.starvation_wait_ms=120000;
  for(const p of v.filter(x=>x.type==='PLAN'))for(const n of p.nodes){n.history.observed_idle_since_ms=null;n.history.queue_without_capacity_since_ms=null;}
  rewrite(dir,v);assert.equal(readCapacityControl(dir,{runId:RUN}).recordingStatus,'COMPLETE');
}));
test('future idle evidence is rejected',()=>copy('complete',dir=>{
  const v=rows(),p=v.find(x=>x.type==='PLAN');p.nodes[0].history.observed_idle_since_ms=p.at_ms+1;
  rewrite(dir,v);assert.throws(()=>readCapacityControl(dir,{runId:RUN}),/future reclamation history/);
}));
test('negative actual queue wait is rejected',()=>copy('complete',dir=>{
  const v=rows(),p=v.find(x=>x.type==='PLAN');p.nodes[0].history.queue_without_capacity_since_ms=-1;
  rewrite(dir,v);assert.throws(()=>readCapacityControl(dir,{runId:RUN}),/invalid queue_without/);
}));
test('incomplete reclamation config is rejected',()=>copy('complete',dir=>{
  const v=rows();v[0].config.idle_reclaim_after_ms=300000;delete v[0].config.starvation_wait_ms;
  rewrite(dir,v);assert.throws(()=>readCapacityControl(dir,{runId:RUN}),/incomplete reclamation configuration/);
}));

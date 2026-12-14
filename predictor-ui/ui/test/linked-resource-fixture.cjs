'use strict';
// A deterministic two-node replay for UI interaction tests. No experiment measurements.
const base = require('./resource-workspace-fixture.cjs');
const minute = 60000;
const run = structuredClone(base.run);
run.multi.run_id = 'linked-workspace-test';
run.label = 'Resource selection regression';
const [west, east] = run.nodes;
const point = (id, t, node, previous, offset) => ({
  device_id:id, time_ms:t*minute, previous_node:previous, current_node:node,
  latitude:west.latitude+offset, longitude:west.longitude+(node===east.name?0.020:0)+t*.000004
});
for (const {id,data} of run.devices) {
  data.observations = id===0 ? [
    point(id,1,west.name,'NONE',.001), point(id,300,west.name,west.name,.001),
    point(id,402.35,'NONE',west.name,.006), point(id,482.35,east.name,'NONE',.001),
    point(id,483.35,east.name,east.name,.001)
  ] : [point(id,1,west.name,'NONE',-.009),point(id,483.35,west.name,west.name,-.009)];
  data.deviceData = [{time_ms:minute,generated_bytes:256,upload_completed_bytes:16},
    {time_ms:483*minute,generated_bytes:6400,upload_completed_bytes:5900}];
  data.frames = [data.frames[0], ...[300,402.35,482.35,485,690].map(t=>({...data.frames.at(-1),time_ms:t*minute}))];
}
run.frames = run.devices[0].data.frames;
for (const node of run.nodeLoad.nodes) {
  const block=(model,version,origin,values)=>values.map((predicted_bytes,i)=>({node_id:node.node_id,model,version,
    origin_ms:origin*minute,origin_index:origin,target_ms:(origin+i+1)*minute,target_index:origin+i+1,
    lead_steps:i+1,predicted_bytes,inference_vector_ms:1}));
  node.baseline.push(...block('LR','online-v1',298,[2300,2100,2000,1950,1900]));
  node.predictions.push(...block('LSTM','v0001',478,[4100,3900,3700,3600,3400,3300,3250,3240,3220,3200,3100]));
  node.samples.push({index:485,time_ms:485*minute,value:3614});
}
const template=base.read({runId:'both-inputs',nodeId:west.name,cutoffMs:100001,historyMs:0});
function snapshot(request) {
  const out=structuredClone(template), d=out.latest, t=Math.floor(request.cutoffMs/minute);
  Object.assign(out,request,{lastForecastDecisionMs:t>485?485*minute:null,changes:[],overview:[]});
  if(t<1){out.latest=null;out.series=[];return out;}
  const late=t>=478, ended=t>485, working=request.nodeId===west.name && !ended;
  const time=t*minute;
  Object.assign(d,{atMs:time,samplingEnded:ended,finished:ended,requested:1,approved:working?1:0});
  Object.assign(d.actual,{atMs:time,queuedBytes:t===485?3614:1800+t+(request.nodeId===west.name?0:10000),runningTasks:working?1:0});
  Object.assign(d.actual.capacity,{reserved:working?1:0,ready:working?1:0,busy:working?1:0,memoryBytes:working?4*2**30:0});
  d.workload={status:ended||t<300?'SAMPLING_ENDED':'AVAILABLE',model:ended||t<300?null:late?'LSTM':'LR',
    version:ended||t<300?null:late?'v0001':'online-v1',originMs:(late?478:298)*minute,publishedAtMs:(late?478:298)*minute,
    selectedAtMs:time,targetMs:ended||t<300?null:(late?488:303)*minute,queuedBytes:ended||t<300?null:late?3200:1900,current:!ended};
  const vm=d.execution.instances[0];
  Object.assign(vm,{id:working?73:334,allocated:working?{cores:2,memoryBytes:4*2**30,processingPerMs:1}:null,
    hostIndex:working?0:null,state:working?'RUNNING':'SHUTDOWN',busy:working,ready:working,
    task:working?{inputBytes:5120,initialWork:480,remainingWork:t>=301?120:360,progress:t>=301?.75:.25,
      startedAtMs:1*minute,accountedAtMs:time,registered:true}:null});
  d.execution.atMs=time;
  d.execution.untilMs=ended?null:(t+1)*minute;
  if(working && (t===463 || t===464)) {
    const bytes=t===463?224:112, work=bytes*480/5120;
    vm.id=332;
    vm.allocated.processingPerMs=.004;
    vm.task={inputBytes:bytes,initialWork:work,remainingWork:work,progress:0,
      startedAtMs:time,accountedAtMs:time,registered:true};
    if(t===464)vm.previousTask={atMs:time,startedAtMs:463*minute,inputBytes:224,lastSeenAtMs:463*minute,progress:0};
  }
  out.series=[{...d.actual,requested:d.requested,approved:d.approved}];
  return out;
}
let chartWindow;
function read(request) {
  const out = snapshot(request);
  out.budget = {processingLimit:1, processingUsed:null, memoryLimitBytes:32*2**30, memoryUsedBytes:null, memoryCommittedBytes:null};
  if (out.latest) {
    out.overview = run.nodes.map(({name:nodeId}) => {
      const d = nodeId === request.nodeId ? out.latest : snapshot({...request,nodeId}).latest;
      return {nodeId, atMs:d.atMs, applied:true, observation:d.actual, requested:d.requested, approved:d.approved,
        workload:d.workload, expectedArrivals:d.mobility.expectedConnectionArrivals, vmSizesBytes:[4*2**30], hostReservationBytes:0};
    });
    out.budget.memoryUsedBytes = out.overview.reduce((sum,n) => sum + n.observation.capacity.memoryBytes,0);
    out.budget.memoryCommittedBytes = out.budget.memoryUsedBytes;
  }
  if (!request.includeChartWindow) return out;
  if (!chartWindow) {
    chartWindow = {fromMs:0, untilMs:null, nodes:run.nodes.map(({name:nodeId}) => {
      const decisions = [], points = [];
      for (let t = 1; t <= 690; t++) {
        const d = snapshot({runId:run.multi.run_id, nodeId, cutoffMs:t*minute, historyMs:0}).latest;
        decisions.push({atMs:d.atMs, workload:d.workload});
        points.push({atMs:d.atMs, queuedBytes:d.actual.queuedBytes, requested:d.requested,
          approved:d.approved, capacity:{ready:d.actual.capacity.ready}});
      }
      return {nodeId, decisions, points, hasEarlier:false};
    })};
  }
  return {...out, chartWindow};
}
module.exports={run,read};

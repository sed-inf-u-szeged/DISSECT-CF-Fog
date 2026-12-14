'use strict';
// Synthetic UI data plus a recorded simulator contract fixture. No experiment results.
const path=require('node:path'),root=path.resolve(__dirname,'..');
const {build,csv}=require(path.join(root,'mobility-results'));
const {fixture}=require(path.join(root,'test/mobility-fixture.cjs'));
const {fixture:loadFixture}=require(path.join(root,'test/node-load-fixture.cjs'));
const {readNodeLoad}=require(path.join(root,'node-load-results'));
const {CapacityControlSession}=require(path.join(root,'capacity-control-session'));
const traceRoot=process.env.BALANCE_TRACE_CONTRACT_DIR||path.join(root,'../../simulator/target/capacity-trace-contract');
const session=new CapacityControlSession(path.join(traceRoot,'complete'),'s08a-contract');
const dualInputSession=new CapacityControlSession(path.join(traceRoot,'mobility'),'s08a-contract');
const run=build(fixture(),'S17 synthetic UI verification — not an experiment');
const files=loadFixture(run.learning.run_id);
run.nodeLoad=readNodeLoad(n=>files[n],n=>n in files,csv,run.learning.run_id,run.nodes.map(n=>n.name));
const frame=run.frames[0];
run.frames=[{...frame,time_ms:1},...run.frames.slice(0,-1).filter(f=>f.time_ms>100001),{...run.frames.at(-1),time_ms:361*60000+1}].sort((a,b)=>a.time_ms-b.time_ms);
run.comparison={methods:['TCN'],predictions:run.learning.predictions.filter(p=>p.model==='LSTM').map(p=>({...p,model:'TCN'})),
 evaluations:run.learning.evaluations.filter(e=>e.model==='LSTM').map(e=>({...e,model:'TCN'})),versions:[]};
run.multi={capacity_control:true,run_id:run.learning.run_id,worker_processes:1};
const zero=JSON.parse(JSON.stringify(run)),one=JSON.parse(JSON.stringify(run));
one.observations.forEach(o=>o.device_id=1);one.learning.device_id=1;
run.devices=[{id:0,data:zero},{id:1,data:one}];

function read(request){
 if(request.runId==='legacy')return {recordingStatus:'NOT_RECORDED'};
 const both=request.runId==='both-inputs';
 const ids=both?{'mobility-west':'Dű节点'}:{'mobility-west':'one','mobility-east':'two'};
 const data=(both?dualInputSession:session).query({...request,runId:'s08a-contract',nodeId:ids[request.nodeId]});
 // Synthetic terminal-drain state for template verification, not an experiment.
 if(request.runId==='terminal-release' && data.latest?.atMs===100001){
   Object.assign(data.latest,{samplingEnded:true,producersSettled:true,terminalNode:true,requested:1,approved:1});
   Object.assign(data.latest.workload,{status:'SAMPLING_ENDED',queuedBytes:null,targetMs:null});
 }
 data.runId=request.runId;data.nodeId=request.nodeId;
 if (data.chartWindow) {
   data.chartWindow.nodes = data.chartWindow.nodes.map(entry => ({...entry,
     nodeId:Object.keys(ids).find(k=>ids[k]===entry.nodeId) ?? entry.nodeId}));
 }
 for(const row of data.overview??[])row.nodeId=Object.keys(ids).find(k=>ids[k]===row.nodeId)??row.nodeId;
 return data;
}
module.exports={run,read};

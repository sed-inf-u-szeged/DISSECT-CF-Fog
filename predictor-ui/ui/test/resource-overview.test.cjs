'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {execution,CapacityControlSession}=require('../capacity-control-session');
const {build,readMobilityRun,csv}=require('../mobility-results');
const {fixture}=require('./mobility-fixture.cjs');
const {writeFixture}=require('./mobility-multi-fixture.cjs');
const ts=require('typescript'),Module=require('node:module');
function typescript(relative){const file=path.resolve(__dirname,relative),m=new Module(file,module);m.paths=module.paths;m._compile(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,file);return m.exports;}
const {controlForecastCurve}=typescript('../src/app/shared/control-forecast-curve.ts');
const {estimatedTaskFraction}=typescript('../src/app/shared/vm-task-progress.ts');
const resource={cpu_count:2,memory_bytes:4000,processing_per_ms:.002};
function snapshot(task,changes={}){return {observed_at_ms:2000,remaining_compute_work:task?.remaining_compute_work??0,hosts:[{index:0,state:'RUNNING',total:resource,free:resource,available_including_reservations:resource}],applications:[{application_id:'app',instances:[{instance_id:1,state:'RUNNING',native_ready:true,busy:!!task,draining:false,host_index:0,allocated:resource,task,...changes}]}],broker:{instance_id:99,state:'RUNNING',native_ready:true,busy:false,draining:false,host_index:0,allocated:resource,task:null}};}
const task={input_bytes:5120,initial_compute_work:480,remaining_compute_work:120,started_at_ms:1000,accounted_at_ms:1500,registered:true};
test('work estimate is bounded to one recorded decision, measured progress stays intact',()=>{
 const zero={...task,initial_compute_work:2,remaining_compute_work:2,started_at_ms:2000,accounted_at_ms:2000};
 const e=execution(snapshot(zero),undefined,8000),vm=e.instances[0];
 assert.equal(estimatedTaskFraction(vm,e,2000),null);
 assert.equal(estimatedTaskFraction(vm,e,2250),.25);
 assert.equal(estimatedTaskFraction(vm,e,2500),.5);
 assert.equal(estimatedTaskFraction(vm,e,3050),1);
 assert.equal(vm.task.progress,0);
 assert.equal(estimatedTaskFraction(vm,e,2250),.25);
 for(const t of [1999,8000,9000])assert.equal(estimatedTaskFraction(vm,e,t),null);
 for(const change of [{busy:false},{ready:false},{allocated:null},{task:{...vm.task,registered:false}},
     {task:{...vm.task,accountedAtMs:null}},{task:{...vm.task,progress:null}}])
   assert.equal(estimatedTaskFraction({...vm,...change},e,2500),null);
 assert.equal(estimatedTaskFraction(vm,{...e,untilMs:null},2500),null);
 assert.equal(estimatedTaskFraction(vm,{...e,atMs:3100},3150),null);
});
test('previous task is determined by the recorded VM and cursor, including seeks and idle periods',()=>{
 const root=process.env.BALANCE_TRACE_CONTRACT_DIR||path.resolve(__dirname,'../../../simulator/target/capacity-trace-contract');
 const session=new CapacityControlSession(path.join(root,'complete'),'s08a-contract');
 const at=t=>session.query({runId:'s08a-contract',nodeId:'one',cutoffMs:t,historyMs:0}).latest;
 const current=t=>at(t).execution.instances.find(v=>v.id===1633);
 assert.equal(current(95001).previousTask,undefined);
 assert.equal(at(95600).execution.untilMs,96001);
 assert.equal(current(95600).task.startedAtMs,95000);
 assert.equal(current(96001).previousTask.startedAtMs,95000);
 assert.equal(current(96001).task.startedAtMs,96000);
 assert.equal(current(96001).previousTask.progress,0);
 assert.equal(current(98500).task,null);
 assert.equal(current(98500).previousTask.startedAtMs,97000);
 assert.equal(current(95600).previousTask,undefined);
 assert.equal(at(100001).previousDecision.atMs,99001);
});
test('only a matching journal completion at or before replay can confirm that a short task finished',()=>{
 const fixtures=process.env.BALANCE_TRACE_CONTRACT_DIR||path.resolve(__dirname,'../../../simulator/target/capacity-trace-contract');
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'vm-journal-'));
 try {
   const runId='s08a-contract', filename='capacity-control-trace.jsonl';
   fs.copyFileSync(path.join(fixtures,'complete',filename),path.join(directory,filename));
   const query=(session,cutoffMs)=>session.query({runId,nodeId:'one',cutoffMs,historyMs:0}).latest.execution.instances[0];
   const first=query(new CapacityControlSession(directory,runId),95001);
   const event={schema_version:1,run_id:runId,service_id:'one/'+first.applicationId,bytes:first.task.inputBytes,task_id:'recorded-task'};
   const start={...event,event:'TASK_STARTED',time_ms:95000,vm_id:String(first.id)};
   const end={...event,event:'TASK_COMPLETED',time_ms:95350};
   const journal=path.join(directory,'task_events.jsonl');
   const write=(a,b)=>fs.writeFileSync(journal,JSON.stringify(a)+'\n'+JSON.stringify(b)+'\n');
   write(start,end);
   const session=new CapacityControlSession(directory,runId);
   assert.equal(query(session,95349).task.completedAtMs,null);
   assert.equal(query(session,95350).task.completedAtMs,95350);
   assert.equal(query(session,96001).previousTask.completedAtMs,95350);
   assert.equal(query(session,96001).task.completedAtMs,null);
   assert.equal(query(session,95200).task.completedAtMs,null);
   for(const changed of [{bytes:event.bytes+1},{service_id:'another/app'},{run_id:'other'},{task_id:'other'}]){
     write(start,{...end,...changed});
     assert.equal(query(new CapacityControlSession(directory,runId),95400).task.completedAtMs,null);
   }
   fs.writeFileSync(journal,'invalid optional journal\n');
   assert.equal(query(new CapacityControlSession(directory,runId),95400).task.progress,0);
 } finally {fs.rmSync(directory,{recursive:true,force:true});}
});
test('VM progress uses recorded compute work and checkpoint, not input bytes or replay elapsed time',()=>{
 const result=execution(snapshot(task)),v=result.instances[0];assert.equal(v.task.progress,.75);assert.equal(v.task.inputBytes,5120);assert.equal(v.task.accountedAtMs,1500);assert.equal(result.atMs,2000);assert.equal(result.instances.length,1);assert.equal(result.broker.id,99);assert.equal(v.allocated.cores,2);
});
test('task replacement resets progress and idle has no fabricated zero-percent task',()=>{
 assert.equal(execution(snapshot({...task,initial_compute_work:96,remaining_compute_work:96,started_at_ms:2000,accounted_at_ms:2000})).instances[0].task.progress,0);
 assert.equal(execution(snapshot(null)).instances[0].task,null);
});
test('draining, starting and broker allocations remain separate from task progress',()=>{
 const v=execution(snapshot(task,{draining:true,native_ready:false})).instances[0];assert.equal(v.draining,true);assert.equal(v.ready,false);assert.equal(v.task.progress,.75);
 const empty=execution(snapshot(null,{allocated:null,host_index:null,native_ready:false})).instances[0];assert.equal(empty.allocated,null);assert.equal(empty.hostIndex,null);
});
test('invalid work or missing/future/pre-task checkpoint never becomes a convincing progress bar',()=>{
 for(const change of [{initial_compute_work:0},{remaining_compute_work:481},{remaining_compute_work:-1},{remaining_compute_work:NaN},{accounted_at_ms:null},{accounted_at_ms:2100},{accounted_at_ms:900}])assert.equal(execution(snapshot({...task,...change})).instances[0].task.progress,null,JSON.stringify(change));
});
function forecast(model='LSTM',version='v1',origin=1000,target=3000,value=30){return {status:'AVAILABLE',current:true,model,version,originMs:origin,publishedAtMs:origin,selectedAtMs:origin,targetMs:target,queuedBytes:value};}
const prediction=(model,version,origin,target,value)=>({node_id:'one',model,version,origin_ms:origin,target_ms:target,predicted_bytes:value});
function loadRun(){return {nodes:[{node_id:'one',baseline:[],predictions:[prediction('LSTM','v1',1000,2000,20),prediction('LSTM','v1',1000,3000,30),prediction('GRU','v2',2000,3000,50),prediction('GRU','v2',2000,4000,60),prediction('LSTM','v9',10000,11000,999)]},{node_id:'two',baseline:[],predictions:[{...prediction('LSTM','v1',1000,3000,900),node_id:'two'}]}]};}
test('model change and rewind restore the exact saved model/version/origin curve',()=>{
 const run=loadRun(),a={atMs:1000,workload:forecast()},b={atMs:2000,workload:forecast('GRU','v2',2000,3000,50)};
 assert.deepEqual(controlForecastCurve(run,'one',a,1000).points,[{atMs:2000,value:20},{atMs:3000,value:30}]);
 assert.match(controlForecastCurve(run,'one',b,2000).label,/GRU v2/);assert.equal(controlForecastCurve(run,'one',b,2000).points.at(-1).value,60);
 assert.match(controlForecastCurve(run,'one',a,1000).label,/LSTM v1/);
});
test('full forecast is not guessed from a different node, version, origin or mismatched target',()=>{
 for(const [node,f] of [['two',forecast()],['one',forecast('LSTM','missing')],['one',forecast('LSTM','v1',900)],['one',forecast('LSTM','v1',1000,3000,999)]]){
  const curve=controlForecastCurve(loadRun(),node,{atMs:1000,workload:f},1000);assert.equal(curve.points.length,1);assert.match(curve.note,/Only the recorded control target/);
 }
});
test('unavailable/sampling-ended and future selection cannot display a selected curve',()=>{
 const run=loadRun();
 assert.deepEqual(controlForecastCurve(run,'one',{atMs:2000,workload:forecast()},1000).points,[]);
 assert.deepEqual(controlForecastCurve(run,'one',{atMs:1000,workload:{...forecast(),selectedAtMs:1100}},1000).points,[]);
 assert.deepEqual(controlForecastCurve(run,'one',{atMs:1000,workload:{...forecast(),status:'SAMPLING_ENDED'}},1000).points,[]);
});
test('missing publication evidence or saved block keeps the original control point only',()=>{
 for(const [run,f] of [[undefined,forecast()],[loadRun(),{...forecast(),publishedAtMs:null}],[loadRun(),{...forecast(),publishedAtMs:1001}]])assert.equal(controlForecastCurve(run,'one',{atMs:1000,workload:f},1000).points.length,1);
});
test('conflicting duplicate forecasts are rejected instead of joined',()=>{
 const run=loadRun();run.nodes[0].predictions.push(prediction('LSTM','v1',1000,3000,45));assert.equal(controlForecastCurve(run,'one',{atMs:1000,workload:forecast()},1000).points.length,1);
});
const head='device_id,time_ms,sequence,event,generated_bytes,upload_completed_bytes\n';
function dataFile(id,end,generated=0,uploaded=generated){return head+`${id},0,1,INITIAL,0,0\n${id},1000,2,GENERATED,${generated},0\n${id},1000,3,UPLOADED,${generated},${uploaded}\n${id},${end},4,FINAL,${generated},${uploaded}\n`;}
test('old results keep absent device history distinct from known zero and new same-time events retain order',()=>{
 const t=fixture(),old=build(t,'old');assert.equal(old.deviceData,undefined);
 t['device_data.csv']=dataFile(0,old.frames.at(-1).time_ms,Number(old.props.generated_bytes));
 const result=build(t,'new');assert.equal(result.deviceData.length,4);assert.equal(result.deviceData[2].time_ms,1000);assert.equal(result.deviceData[2].sequence,3);
});
test('device data rejects mixed identity, decreasing counters, missing final, wrong totals or future evidence',()=>{
 const t=fixture(),r=build(t,'base'),end=r.frames.at(-1).time_ms,valid=dataFile(0,end,Number(r.props.generated_bytes));
 for(const malformed of [valid.replace('0,0,1,','1,0,1,'),valid.replace(',3,UPLOADED,',',1,UPLOADED,'),valid.replace('FINAL','UPLOADED'),valid.replace(`${end},4,`,`${end+1},4,`),valid.replace(',4,FINAL,0,0',',4,FINAL,1,1')])assert.throws(()=>build({...t,'device_data.csv':malformed},'invalid'),/device data accounting/);
});
test('multi-device loader keeps independent optional device histories through the existing result stream',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'resource-devices-'));
 try{writeFixture(dir,2);const old=readMobilityRun(dir),end=old.frames.at(-1).time_ms;fs.writeFileSync(path.join(dir,'devices/1/device_data.csv'),dataFile(1,end));
 const r=readMobilityRun(dir);assert.equal(r.devices[0].data.deviceData,undefined);assert.equal(r.devices[1].data.deviceData.at(-1).device_id,1);
 const chunks=[];await require('../mobility-result-stream').streamRun(r,p=>{chunks.push(p);return Promise.resolve();});
 const devicePackets=chunks.filter(p=>p.section==='device');assert.ok(devicePackets.some(p=>p.text.includes('deviceData')));
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('per-VM details follow the chosen boundary and are absent for an unconfirmed plan',()=>{
 const fixtures=process.env.BALANCE_TRACE_CONTRACT_DIR||path.resolve(__dirname,'../../../simulator/target/capacity-trace-contract');
 const s=new CapacityControlSession(path.join(fixtures,'complete'),'s08a-contract');
 const request=t=>({runId:'s08a-contract',nodeId:'one',cutoffMs:t,historyMs:0});
 const end=s.query(request(9999999));assert.equal(end.latest.execution.atMs,end.latest.atMs);
 const early=s.query(request(1));assert.equal(early.latest.execution.atMs,1);assert.notEqual(early.latest.execution.atMs,end.latest.execution.atMs);
 assert.equal(early.series.some(p=>'execution' in p),false);
 assert.equal(new CapacityControlSession(path.join(fixtures,'failed'),'s08a-contract').query(request(9999999)).latest.execution,null);
});

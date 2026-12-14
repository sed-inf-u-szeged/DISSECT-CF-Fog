'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {EventEmitter}=require('node:events');
const {CapacityControlSession,capacity}=require('../capacity-control-session');
const {CapacityControlLoader}=require('../capacity-control-loader');
const {readCapacityControl,FILE}=require('../capacity-control-results');
const fixtures=process.env.BALANCE_TRACE_CONTRACT_DIR||path.resolve(__dirname,'../../../simulator/target/capacity-trace-contract');
const RUN='s08a-contract',dir=name=>path.join(fixtures,name);
const request=(cutoffMs=100001,nodeId='one')=>({runId:RUN,nodeId,cutoffMs,historyMs:0});
const open=name=>new CapacityControlSession(dir(name),RUN);
function temp(fn){const d=fs.mkdtempSync(path.join(os.tmpdir(),'s08b-ui-'));try{return fn(d);}finally{fs.rmSync(d,{recursive:true,force:true});}}
test('dual-forecast shortcut identifies a confirmed decision without looking beyond replay',()=>{
  const s=open('mobility');
  assert.equal(s.query(request(100000,'Dű节点')).lastForecastDecisionMs,null);
  assert.equal(s.query(request(100001,'Dű节点')).lastForecastDecisionMs,100001);
  const late=s.query({...request(9999999,'Dű节点'),historyMs:1});
  assert.equal(late.lastForecastDecisionMs,100001);assert.equal(late.latest.workload.current,false);
  assert.deepEqual(late.series,[]); // Navigation is not restricted by the chart window.
  assert.equal(s.query(request(9999999,'missing-node')).lastForecastDecisionMs,null);
});
test('shortcut never substitutes missing or rejected forecasts for available inputs',()=>{
  for(const name of ['complete','unknown','future-rejected','failed']) {
    assert.equal(open(name).query(request(9999999)).lastForecastDecisionMs,null,name);
  }
});
test('a plan with both forecasts still needs recorded execution for the shortcut',()=>temp(d=>{
  const rows=fs.readFileSync(path.join(dir('mobility'),FILE),'utf8').trim().split('\n').map(JSON.parse);
  fs.writeFileSync(path.join(d,FILE),rows.filter(r=>r.type!=='APPLIED').map(r=>JSON.stringify(r)+'\n').join(''));
  const result=new CapacityControlSession(d,RUN).query(request(100001,'Dű节点'));
  assert.equal(result.latest.applied,false);assert.equal(result.lastForecastDecisionMs,null);
}));
test('indexed replay matches validated observations at every recorded boundary',()=>{
  const session=open('complete'),reference=readCapacityControl(dir('complete'),{runId:RUN});
  for(const sample of reference.series){
    const r=session.query(request(sample.atMs)),n=sample.nodes[0];
    assert.equal(r.latest.atMs,sample.atMs);assert.equal(r.latest.actual.queuedBytes,n.queuedBytes);
    assert.equal(r.latest.actual.capacity.reserved,n.capacity.reserved);
    assert.equal(r.latest.approved,n.approvedTarget);assert.ok(r.series.every(x=>x.atMs<=sample.atMs));
  }
});
test('rewinding from settlement does not reveal final results',()=>{
  const s=open('complete'),final=s.query(request(9999999));assert.equal(final.latest.finished,true);
  const early=s.query(request(1));assert.equal(early.latest.finished,false);assert.equal(early.latest.actual.completedBytes,0);
  assert.equal(early.series.length,1);
});
test('terminal release metadata follows the recorded node and replay time',()=>{
  const s=open('complete');
  const end=s.query(request(101001)).latest;
  assert.equal(end.samplingEnded,true);assert.equal(end.producersSettled,true);assert.equal(end.terminalNode,true);
  assert.equal(s.query(request(101001,'unrecorded-node')).latest,null);
  const before=s.query(request(100001)).latest;
  assert.equal(before.samplingEnded,false);assert.equal(before.producersSettled,false);assert.equal(before.terminalNode,false);
});
test('before first decision has no fabricated zero capacity or queue',()=>{
  const r=open('mobility').query(request(100000,'Dű节点'));assert.equal(r.latest,null);assert.deepEqual(r.series,[]);
});
test('geometry and connection arrivals remain separate and keep target times',()=>{
  const r=open('mobility').query(request(100001,'Dű节点')),m=r.latest.mobility;
  assert.equal(m.counts.ENTER,1);assert.equal(m.counts.LEAVE,1);assert.equal(m.expectedConnectionArrivals,1);
  assert.equal(m.total,2);assert.ok(m.targetToMs>m.targetFromMs);assert.equal(m.currentCount,2);
  assert.equal(r.latest.workload.queuedBytes,0);assert.equal('arrivingBytes' in m,false);
});
test('expired prediction remains explicitly historical',()=>{
  const r=open('mobility').query(request(9999999,'Dű节点'));
  assert.equal(r.latest.mobility.currentCount,0);assert.equal(r.latest.workload.current,false);
  assert.equal(r.latest.atMs,100001);assert.equal(r.series.at(-1).atMs,100001);
});
test('missing forecasts are unknown rather than zero predicted demand',()=>{
  const d=open('unknown').query(request()).latest;assert.equal(d.workload.queuedBytes,null);
  assert.equal(d.workload.status,'WARMING_UP');assert.equal(d.mobility.counts.UNCERTAIN,1);
});
test('rejected future input cannot become a displayed forecast',()=>{
  const d=open('future-rejected').query(request()).latest;
  assert.equal(d.workload.queuedBytes,null);assert.equal(d.workload.targetMs,null);assert.equal(d.workload.status,'AFTER_CUTOFF');
});
test('unconfirmed plan has no fabricated after-execution observation',()=>{
  const d=open('failed').query(request());assert.equal(d.latest.applied,false);assert.equal(d.latest.actual,null);
  assert.ok(d.latest.error);assert.deepEqual(d.series,[]);
});
test('history range excludes out-of-range observations',()=>{
  const r=open('complete').query({...request(),historyMs:2000});assert.ok(r.series.length>1);
  assert.ok(r.series.every(p=>p.atMs>=98001&&p.atMs<=100001));
});
test('another node never receives the previously selected node data',()=>{
  const s=open('mobility');s.query(request(100001,'Dű节点'));
  const r=s.query(request());assert.equal(r.recordingStatus,'NODE_NOT_RECORDED');assert.equal(r.latest,null);
});
test('run identity and invalid replay requests are rejected',()=>{
  const s=open('complete');assert.throws(()=>s.query({...request(),runId:'other'}),/identity/);
  for(const cutoffMs of [-1,NaN,Infinity,1.5])assert.throws(()=>s.query({...request(),cutoffMs}),/time/);
});
test('old results remain explicitly not recorded',()=>temp(d=>{
  const r=new CapacityControlSession(d,RUN).query(request());assert.equal(r.recordingStatus,'NOT_RECORDED');assert.equal(r.latest,null);
}));
test('a modified trace invalidates a cached index',()=>temp(d=>{
  fs.copyFileSync(path.join(dir('complete'),FILE),path.join(d,FILE));const s=new CapacityControlSession(d,RUN);
  fs.appendFileSync(path.join(d,FILE),'\n');assert.throws(()=>s.query(request()),/changed/);
}));
test('a changed manifest also invalidates a cached index',()=>temp(d=>{
  fs.copyFileSync(path.join(dir('complete'),FILE),path.join(d,FILE));const s=new CapacityControlSession(d,RUN);
  fs.writeFileSync(path.join(d,'multi-device.json'),JSON.stringify({run_id:'other'}));assert.throws(()=>s.query(request()),/changed/);
}));
test('ready capacity excludes draining; unavailable does not mean starting',()=>{
  const alloc={cpu_count:2,memory_bytes:100};
  const c=capacity({broker:{native_ready:false},applications:[{instances:[
    {allocated:alloc,native_ready:true,draining:true,busy:true},
    {allocated:alloc,native_ready:false,draining:false,busy:false},
    {allocated:alloc,native_ready:true,draining:false,busy:false},
    {allocated:null,native_ready:false,draining:false,busy:false}]}]});
  assert.equal(c.reserved,3);assert.equal(c.ready,1);assert.equal(c.draining,1);assert.equal(c.notReady,1);assert.equal(c.brokerReady,false);
});
test('actual drain cancellation replaces prior intent',()=>{
  const d=open('drain-cancel').query(request(9999999)).latest;assert.equal(d.before.capacity.draining,1);
  assert.equal(d.actual.capacity.draining,0);assert.ok(d.events.some(e=>e.action==='DRAIN_CANCELLED'));
});
test('reading replay leaves the source bytes untouched',()=>{
  const file=path.join(dir('complete'),FILE),before=fs.readFileSync(file),s=open('complete');s.query(request(1));s.query(request());
  assert.deepEqual(fs.readFileSync(file),before);
});
class FakeWorker extends EventEmitter {postMessage(v){this.sent=v;}terminate(){this.terminated=true;}}
test('rapid scrubbing keeps active and newest request only',async()=>{
  let w;const l=new CapacityControlLoader({makeWorker:()=>w=new FakeWorker()});l.reset('demo');
  try{
    const a=l.query(request(1)),b=l.query(request(2)),c=l.query(request(3));
    assert.equal((await b).recordingStatus,'SUPERSEDED');
    w.emit('message',{id:w.sent.id,data:{cutoffMs:1}});assert.equal((await a).cutoffMs,1);
    assert.equal(w.sent.request.cutoffMs,3);w.emit('message',{id:w.sent.id,data:{cutoffMs:3}});assert.equal((await c).cutoffMs,3);
  }finally{l.reset();}
});
test('opening another run settles old requests and ignores the old worker',async()=>{
  const workers=[];const l=new CapacityControlLoader({makeWorker:()=>{const w=new FakeWorker();workers.push(w);return w;}});
  l.reset('first');const old=l.query(request());l.reset('second');assert.equal((await old).recordingStatus,'SUPERSEDED');
  const newer=l.query(request());workers[0].emit('message',{id:1,data:{wrong:true}});
  workers[1].emit('message',{id:workers[1].sent.id,data:{right:true}});assert.equal((await newer).right,true);l.reset();
});
test('worker failure rejects active and pending requests',async()=>{
  let w;const l=new CapacityControlLoader({makeWorker:()=>w=new FakeWorker()});l.reset('demo');
  const a=assert.rejects(l.query(request()),/broken/),b=assert.rejects(l.query(request(2)),/broken/);
  w.emit('error',new Error('broken'));await Promise.all([a,b]);l.reset();
});
test('real worker can replay and rewind the indexed fixture',async()=>{
  const l=new CapacityControlLoader();l.reset(dir('complete'));
  try{const a=await l.query(request(9999999));assert.equal(a.latest.finished,true);
    const b=await l.query(request(1));assert.equal(b.latest.finished,false);assert.equal(b.latest.atMs,1);
  }finally{l.reset();}
});
test('invalid IPC input is rejected without creating a worker',async()=>{
  const l=new CapacityControlLoader({makeWorker:()=>{throw new Error('must not start');}});l.reset('demo');
  await assert.rejects(l.query({...request(),cutoffMs:'1'}),/Invalid/);l.reset();
});
// Test the same pure TypeScript projection compiled by Angular, without a second chart implementation.
const ts=require('typescript'),Module=require('node:module');
const file=path.resolve(__dirname,'../src/app/shared/node-control-display.ts'),compiled=new Module(file,module);
compiled.paths=module.paths;compiled._compile(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,file);
const {buildPlot,byteText,decisionText,terminalRelease,forecastText}=compiled.exports;
test('confirmed terminal release is distinct from a capacity gap and final completion',()=>{
  const d=open('complete').query(request(100001)).latest;
  // Synthetic terminal scope over a recorded drain, to exercise the pre-finish phase.
  Object.assign(d,{samplingEnded:true,producersSettled:true,terminalNode:true,requested:1,approved:1});
  const before=JSON.stringify(d),explanation=decisionText(d);
  assert.equal(terminalRelease(d),true);assert.match(explanation,/0 ready, 1 draining, 0 not ready/);
  assert.match(explanation,/Control completion is not yet confirmed/);
  assert.doesNotMatch(explanation,/still below|Keep the compute|Control recording finished/);
  assert.equal(JSON.stringify(d),before);
  for(const override of [{producersSettled:false},{terminalNode:false},{samplingEnded:false},{applied:false},{actual:null},{actual:undefined}]) {
    assert.equal(terminalRelease({...d,...override}),false);
  }
  const legacy={...d};delete legacy.producersSettled;delete legacy.terminalNode;
  assert.equal(terminalRelease(legacy),false);assert.match(decisionText(legacy),/still below/);
  const finished={...d,finished:true};assert.equal(terminalRelease(finished),false);
  assert.match(decisionText(finished),/Control recording finished/);
});
test('warming up does not claim that a late-run model is collecting its first samples',()=>{
  assert.equal(forecastText('WARMING_UP'),'Forecast not yet available');
  const d=open('unknown').query(request()).latest;
  assert.match(decisionText(d),/Forecast not yet available/);assert.equal(d.workload.status,'WARMING_UP');
});
test('plots preserve forecast target separately and do not invent future actual points',()=>{
  const r=open('mobility').query(request(100001,'Dű节点')),plot=buildPlot(r.series,100001,'queue',r.latest);
  assert.equal(plot.forecast.atMs,r.latest.workload.targetMs);assert.ok(plot.forecast.x>plot.last.x);
  assert.ok(!plot.path.includes('NaN'));assert.equal((plot.path.match(/M/g)||[]).length,1);assert.equal(plot.path.includes('H'),false);
});
test('capacity plot displays actual ready separately from approved target',()=>{
  const r=open('mobility').query(request(100001,'Dű节点')),plot=buildPlot(r.series,100001,'capacity',r.latest);
  assert.notEqual(plot.path,plot.secondary);assert.equal(plot.forecast,null);
});
test('no-data and all-zero plots have finite axes',()=>{
  for(const plot of [buildPlot([],0,'queue'),buildPlot([],0,'capacity')]){
    assert.ok(plot.to>plot.from);assert.ok(plot.max>0);assert.ok(Number.isFinite(plot.replayX));assert.equal(plot.last,null);
  }
  assert.equal(byteText(null),'Not available');assert.equal(byteText(0),'0 B');
});
test('decision explanation does not claim pending execution succeeded',()=>{
  assert.match(decisionText(open('failed').query(request()).latest),/not confirmed/);
});

test('an empty recent window does not pull an expired forecast back into the chart',()=>{
  const d=open('mobility').query(request(9999999,'Dű节点')).latest;
  const p=buildPlot([],9999999,'queue',d,1800000);
  assert.equal(p.from,8199999);assert.equal(p.to,9999999);assert.equal(p.forecast,null);assert.equal(p.last,null);
});

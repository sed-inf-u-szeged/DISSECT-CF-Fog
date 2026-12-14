'use strict';
const {test,after}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {readNodeLoad}=require('../node-load-results'),{csv}=require('../mobility-results');
const {migrationFixture}=require('./node-load-migration-fixture.cjs');
const {MobilityJob}=require('../mobility-job');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'p03-check-'));
const compiled=path.join(temp,'logic.cjs');
require('esbuild').buildSync({stdin:{contents:"export * from './src/app/shared/node-load-live'; export * from './src/app/shared/node-load-aligned'; export * from './src/app/shared/node-load-timeline';",resolveDir:path.resolve(__dirname,'..')},outfile:compiled,bundle:true,platform:'node',format:'cjs'});
const {LiveNodeLoad,buildAlignedLoadScores,buildLoadTimeline}=require(compiled);
after(()=>fs.rmSync(temp,{recursive:true,force:true}));
const parse=f=>readNodeLoad(n=>f[n],n=>n in f,csv,'synthetic-node-load',['mobility-west','mobility-east']);
const write=(f,name,head,rows)=>f[name]=[head.join(','),...rows.map(r=>head.map(k=>r[k]).join(','))].join('\n')+'\n';
function seasonalFixture() {
  const f=migrationFixture(300),sampleRows=csv(f['node_load_samples.csv'],'samples').rows;
  const value=(node,i)=>Number(sampleRows.find(r=>r.node_id===node&&Number(r.sample_index)===i).waiting_assignment_bytes);
  let added=0,matched=0;
  for(const name of ['node_load_baseline_predictions.csv','node_load_baseline_evaluations.csv']) {
    const {head,rows}=csv(f[name],name);
    const extra=rows.filter(r=>r.model==='LR').map(r=>{
      const predicted=value(r.node_id,Number(r.origin_index)-31+(Number(r.target_index)-Number(r.origin_index)-1)%32);
      return {...r,model:'SeasonalNaive32',predicted_bytes:predicted,
        ...(r.actual_bytes!==undefined?{absolute_error_bytes:Math.abs(predicted-Number(r.actual_bytes))}:{})};
    });
    if(name.includes('predictions'))added=extra.length;else matched=extra.length;
    write(f,name,head,rows.concat(extra));
  }
  const fits=f['node_load_baseline_fits.jsonl'].split('\n').map(JSON.parse);
  const extra=fits.filter(r=>r.model==='LR').map(r=>({...r,model:'SeasonalNaive32',raw_values:Array.from({length:64},(_,i)=>value(r.node_id,r.origin_index-31+i%32)),status:{status:'seasonal-repeat',period_samples:32,period_source:'FIXED_SCENARIO_BASELINE',first_used_index:r.origin_index-31,last_used_index:r.origin_index}}));
  f['node_load_baseline_fits.jsonl']=fits.concat(extra).map(JSON.stringify).join('\n');
  const meta=JSON.parse(f['node_load_baseline_summary.json']);meta.models.push('SeasonalNaive32');meta.seasonal_naive_period_samples=32;meta.seasonal_naive_role='COMPARISON_ONLY';
  meta.generated+=added;meta.matched+=matched;meta.unmatched+=added-matched;f['node_load_baseline_summary.json']=JSON.stringify(meta);
  const summary=JSON.parse(f['node_load_model_summary.json']);summary.baselines=meta.models;summary.profile='debug';summary.workflow_debug=true;summary.quality_policy.minimum_within_tolerance_percent=0;summary.quality_policy.relative_tolerance=.2;
  f['node_load_model_summary.json']=JSON.stringify(summary);return f;
}
test('P03 reads debug and seven aligned methods, preserving baseline-only service',()=>{
  const d=parse(seasonalFixture()),n=d.nodes[0];
  assert.equal(d.profile,'debug');assert.equal(d.policy.relative_tolerance,.2);
  assert.deepEqual(d.baselines,['ARIMA','LR','SeasonalNaive32']);assert.ok(n.selections.every(p=>p.model==='LR'));
  const scores=buildAlignedLoadScores(d,n,299*60000);assert.equal(scores.rows.length,7);assert.equal(scores.matched,13);
  assert.ok(scores.rows.every(r=>r.reference80===null));
  const older=buildAlignedLoadScores(d,n,299*60000,191*60000);
  assert.equal(older.rows.find(r=>r.model==='SeasonalNaive32').metrics.count,64);
  assert.equal(typeof older.rows.find(r=>r.model==='SeasonalNaive32').reference80,'boolean');
  const trace=buildLoadTimeline(d,n,299*60000).traces.find(t=>t.model==='SeasonalNaive32');
  assert.equal(trace.state,'Baseline');assert.equal(trace.isBaseline,true);assert.equal(trace.latest.length,64);
});
test('P03 rejects altered seasonal provenance, predictions, and serving ownership',()=>{
  let f=seasonalFixture(),fit=f['node_load_baseline_fits.jsonl'].split('\n').map(JSON.parse);
  fit.find(r=>r.model==='SeasonalNaive32').status.last_used_index++;
  f['node_load_baseline_fits.jsonl']=fit.map(JSON.stringify).join('\n');assert.throws(()=>parse(f),/seasonal provenance/);
  f=seasonalFixture();let {head,rows}=csv(f['node_load_baseline_predictions.csv'],'predictions');rows.find(r=>r.model==='SeasonalNaive32').predicted_bytes=999;
  write(f,'node_load_baseline_predictions.csv',head,rows);assert.throws(()=>parse(f),/past cycle/);
  f=seasonalFixture();({head,rows}=csv(f['node_load_model_selection.csv'],'selected'));rows[0].model='SeasonalNaive32';write(f,'node_load_model_selection.csv',head,rows);
  assert.throws(()=>parse(f),/cannot be selected/);
});
function liveStore() {
  const store=new LiveNodeLoad();
  const record=(kind,time_ms,data)=>({type:'NODE_LOAD',kind,time_ms,run_id:'p03-live',data:{...data,time_ms}});
  store.accept(record('META',0,{run_id:'p03-live',interval_ms:60000,node_ids:['west'],models:[],profile:'debug',baselines:['ARIMA','LR','SeasonalNaive32'],policy:{matched_targets:64,relative_tolerance:.2,absolute_tolerance_bytes:.1,minimum_within_tolerance_percent:0}}));
  for(let i=0;i<=191;i++)store.accept(record('SAMPLE',i*60000,{node_id:'west',index:i,value:i,running_tasks:0,completed_tasks:0}));
  return {store,record};
}
test('P03 live vectors use only the previous cycle and never serve as fallback',()=>{
  const {store,record}=liveStore();
  const vector={node_id:'west',model:'SeasonalNaive32',version:'online-v1',origin_index:191,values:Array.from({length:64},(_,i)=>160+i%32),inference_vector_ms:0};
  assert.throws(()=>store.accept(record('VECTOR',191*60000,{...vector,values:vector.values.map(v=>v+1)})),/past cycle/);
  store.accept(record('VECTOR',191*60000,vector));assert.equal(store.publish().nodes[0].baseline.length,64);
  assert.throws(()=>store.accept(record('SELECTION',191*60000,{node_id:'west',model:'SeasonalNaive32',version:'online-v1',origin_index:191,target_index:192})),/cannot be selected/);
});
test('validated effective config survives later progress records',async()=>{
  const session=path.join(temp,'progress');fs.mkdirSync(session);
  const job=new MobilityJob({root:temp,onStatus:()=>{},onLive:()=>{},onComplete:()=>{}});
  job.state={id:'p03',session,active:true,stage:'PREPARING',config:{strategy:'random-walk'}};
  const effective={strategy:'nomadic',cityTrip:'sopron-szombathely-return',loadProfile:'debug'};
  fs.writeFileSync(path.join(session,'progress.json'),JSON.stringify({stage:'PREPARING',effective_config:effective}));
  await job.pump();assert.deepEqual(job.state.effectiveConfig,effective);
  fs.writeFileSync(path.join(session,'progress.json'),JSON.stringify({stage:'RUNNING'}));
  await job.pump();assert.deepEqual(job.state.effectiveConfig,effective);
});

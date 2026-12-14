'use strict';
const {test,after}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {taskBytes}=require('../task-byte-results');
const {build,csv}=require('../mobility-results');
const {fixture:mobilityFixture,csv:writeCsv}=require('./mobility-fixture.cjs');
const {fixture:nodeFixture}=require('./node-load-fixture.cjs');
const {readNodeLoad}=require('../node-load-results');
const {LiveJournal}=require('../mobility-job');
const {liveRecords}=require('./live-node-load-fixture.cjs');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'task-byte-tests-')),compiled=path.join(tmp,'live.cjs');
require('esbuild').buildSync({stdin:{contents:"export * from './src/app/shared/node-load-live';",resolveDir:path.resolve(__dirname,'..')},outfile:compiled,bundle:true,platform:'node',format:'cjs'});
const {LiveNodeLoad}=require(compiled);after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
const readNodes=files=>readNodeLoad(n=>files[n],n=>n in files,csv,'synthetic-node-load',['mobility-west','mobility-east']);

test('legacy bytes stay absent while recorded zero stays numeric',()=>{
  assert.deepEqual(taskBytes({running_tasks:2}),{});
  assert.deepEqual(taskBytes({running_task_bytes:'0',completed_task_bytes:'0'}),{running_task_bytes:0,completed_task_bytes:0});
  assert.equal(build(mobilityFixture(),'legacy').frames[0].nodes[0].running_task_bytes,undefined);
  assert.equal(readNodes(nodeFixture()).nodes[0].samples[0].completed_task_bytes,undefined);
});
test('a partial task retains its actual input and invalid accounting is rejected',()=>{
  const row={running_tasks:1,completed_tasks:2,running_task_bytes:'37',completed_task_bytes:'412',assigned_to_compute_bytes:'449'};
  assert.equal(taskBytes(row).running_task_bytes,37);
  for(const change of [{running_task_bytes:''},{running_task_bytes:-1},{running_task_bytes:true},
    {running_task_bytes:0.5},{running_task_bytes:undefined},{completed_task_bytes:413},
    {running_tasks:0},{completed_tasks:0}])assert.throws(()=>taskBytes({...row,...change}));
  assert.throws(()=>taskBytes({running_task_bytes:0}),/Incomplete/);
});
test('saved event frames retain measured counters without breaking old frame construction',()=>{
  const f=mobilityFixture(),rows=csv(f['node_load.csv'],'load').rows;
  for(const row of rows){row.running_task_bytes=0;row.completed_task_bytes=0;}
  f['node_load.csv']=writeCsv(rows);
  const run=build(f,'new');assert.ok(run.frames.every(frame=>frame.nodes.every(n=>n.running_task_bytes===0&&n.completed_task_bytes===0)));
  rows[2].completed_task_bytes=10;f['node_load.csv']=writeCsv(rows);
  assert.throws(()=>build(f,'corrupt'),/conservation/);
});
test('saved minute samples retain counts and actual bytes and reject a partial new schema',()=>{
  const f=nodeFixture(),rows=csv(f['node_load_samples.csv'],'samples').rows;
  for(const row of rows)Object.assign(row,{running_tasks:1,completed_tasks_total:Number(row.sample_index),
    running_task_bytes:37,completed_task_bytes:Number(row.sample_index)*143,assigned_to_compute_bytes:37+Number(row.sample_index)*143});
  f['node_load_samples.csv']=writeCsv(rows);const sample=readNodes(f).nodes[0].samples[4];
  assert.equal(sample.running_tasks,1);assert.equal(sample.running_task_bytes,37);assert.equal(sample.completed_tasks,4);assert.equal(sample.completed_task_bytes,572);
  rows.forEach(r=>delete r.completed_task_bytes);f['node_load_samples.csv']=writeCsv(rows);
  assert.throws(()=>readNodes(f),/Incomplete/);
});
test('live history retains bytes at each sample time and final verification detects counter changes',()=>{
  const records=liveRecords({minutes:2,models:[]}),store=new LiveNodeLoad(),journal=new LiveJournal();
  for(const row of records){
    if(row.kind==='SAMPLE')Object.assign(row.data,{running_task_bytes:37+row.data.index,completed_task_bytes:143*row.data.index});
    journal.accept(row);if(row.type==='NODE_LOAD')store.accept(row);
  }
  store.publish();journal.verifyNodeLoad(store.data);
  assert.equal(store.statusAt(0)[0].running_task_bytes,37);assert.equal(store.statusAt(90000)[0].completed_task_bytes,143);
  store.data.nodes[0].samples[1].completed_task_bytes++;
  assert.throws(()=>journal.verifyNodeLoad(store.data),/task input bytes/);
});
test('a malformed live byte pair is rejected before the sample is appended',()=>{
  const store=new LiveNodeLoad(),records=liveRecords({minutes:0,models:[]});store.accept(records[1]);
  const sample=records.find(r=>r.kind==='SAMPLE');
  assert.throws(()=>store.accept({...sample,data:{...sample.data,running_task_bytes:37}}),/byte counters/);
  assert.equal(store.data.nodes[0].samples.length,0);store.accept(sample);
  assert.equal(store.statusAt(0)[0].running_task_bytes,undefined);
});

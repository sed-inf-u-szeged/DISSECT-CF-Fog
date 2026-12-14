'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs');
const {CapacityControlSession}=require('../capacity-control-session');
const fixtures=process.env.BALANCE_TRACE_CONTRACT_DIR||path.resolve(__dirname,'../../../simulator/target/capacity-trace-contract');
const query=(s,time=100001,node='one')=>s.query({runId:'s08a-contract',nodeId:node,cutoffMs:time,historyMs:0});
test('all-node overview uses the selected decision time and executed state',()=>{
 const s=new CapacityControlSession(path.join(fixtures,'complete'),'s08a-contract');
 for(const boundary of s.entries){const d=query(s,boundary.atMs);assert.ok(d.overview.length);const n=d.overview.find(n=>n.nodeId==='one');
  assert.equal(n.atMs,d.latest.atMs);assert.deepEqual(n.observation,d.latest.actual);assert.equal(n.approved,d.latest.approved);
  assert.ok(d.changes.every(c=>c.atMs<=boundary.atMs));
 }
});
test('rewinding excludes later model and execution changes',()=>{
 const s=new CapacityControlSession(path.join(fixtures,'complete'),'s08a-contract');query(s,9999999);
 const time=s.entries[0].atMs,d=query(s,time);assert.ok(d.changes.every(c=>c.atMs<=time));assert.ok(d.overview.every(n=>n.atMs<=time));
});
test('unconfirmed execution has unknown all-node resources and budget usage',()=>{
 const d=query(new CapacityControlSession(path.join(fixtures,'failed'),'s08a-contract'));
 assert.ok(d.overview.every(n=>n.observation===null));assert.equal(d.budget.processingUsed,null);assert.equal(d.budget.memoryUsedBytes,null);
});
test('the network table never substitutes a workload forecast for an observation',()=>{
 const d=query(new CapacityControlSession(path.join(fixtures,'unknown'),'s08a-contract'));
 assert.equal(d.overview[0].workload.queuedBytes,null);assert.equal(typeof d.overview[0].observation.queuedBytes,'number');
});
test('display scopes are not accepted as controller inputs and leave the recording unchanged',()=>{
 const file=path.join(fixtures,'complete','capacity-control-trace.jsonl'),before=fs.readFileSync(file);
 const s=new CapacityControlSession(path.dirname(file),'s08a-contract'),a=query(s);
 const b=s.query({runId:'s08a-contract',nodeId:'one',cutoffMs:100001,historyMs:0,modelScope:'TCN'});
 assert.deepEqual(b.latest,a.latest);assert.deepEqual(fs.readFileSync(file),before);
});

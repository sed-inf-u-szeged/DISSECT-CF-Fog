'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {CapacityControlSession} = require('../capacity-control-session');
const fixtures = process.env.BALANCE_TRACE_CONTRACT_DIR || path.resolve(__dirname,'../../../simulator/target/capacity-trace-contract');
const runId = 's08a-contract';
const gib = 2 ** 30;
const open = name => new CapacityControlSession(path.join(fixtures,name), runId);
const query = (session,cutoffMs) => session.query({runId,nodeId:'one',cutoffMs,historyMs:0});

test('memory and working counts agree with the recorded allocated VM inventory on seeks', () => {
  const session = open('complete');
  for (const t of [101001,100001,1,100001]) {
    const snapshot = query(session,t);
    const vms = snapshot.latest.execution.instances.filter(vm => vm.allocated);
    const row = snapshot.overview[0], capacity = row.observation.capacity;
    assert.equal(snapshot.budget.memoryLimitBytes,4*gib);
    assert.deepEqual(row.vmSizesBytes,[4*gib]);
    assert.equal(capacity.reserved,vms.length);
    assert.equal(capacity.busy,vms.filter(vm => vm.busy).length);
    assert.equal(capacity.memoryBytes,vms.reduce((sum,vm) => sum+vm.allocated.memoryBytes,0));
    assert.equal(snapshot.budget.memoryUsedBytes,capacity.memoryBytes);
    assert.equal(snapshot.budget.memoryCommittedBytes,capacity.memoryBytes+row.hostReservationBytes);
  }
  assert.equal(query(session,101001).budget.memoryUsedBytes,0);
  assert.equal(query(session,100001).budget.memoryUsedBytes,4*gib);
});

test('budget is known before first decision, and a plan alone has no observed usage', () => {
  const start = query(open('complete'),0);
  assert.equal(start.budget.memoryLimitBytes,4*gib);
  assert.equal(start.budget.memoryCommittedBytes,null);
  assert.equal(start.latest,null);
  const plan = query(open('failed'),100001);
  assert.equal(plan.latest.applied,false);
  assert.equal(plan.overview[0].hostReservationBytes,null);
  assert.equal(plan.overview[0].observation,null);
  assert.equal(plan.budget.memoryUsedBytes,null);
  assert.equal(plan.budget.memoryCommittedBytes,null);
});

test('a pending host reservation counts toward budget without creating a compute VM', t => {
  const name = 'capacity-control-trace.jsonl';
  const lines = fs.readFileSync(path.join(fixtures,'complete',name),'utf8').trimEnd().split('\n');
  const records = lines.slice(0,3).map(line=>JSON.parse(line));
  const applied = records[2], host = applied.nodes[0].hosts[0];
  assert.equal(applied.type,'APPLIED');
  assert.ok(host.free.memory_bytes >= gib);
  host.free.memory_bytes -= gib;
  applied.held_memory_bytes += gib;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'allocation-replay-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,name),records.map(r=>JSON.stringify(r)+'\n').join(''));
  const d = query(new CapacityControlSession(dir,runId),applied.at_ms);
  assert.equal(d.overview[0].hostReservationBytes,gib);
  assert.equal(d.overview[0].observation.capacity.reserved,0);
  assert.equal(d.budget.memoryUsedBytes,0);
  assert.equal(d.budget.memoryCommittedBytes,gib);
});

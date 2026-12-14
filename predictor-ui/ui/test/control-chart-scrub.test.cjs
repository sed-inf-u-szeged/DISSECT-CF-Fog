'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const {CapacityControlSession} = require('../capacity-control-session');
const {RecordedControlCharts} = require('../capacity-chart-window');
const fixtures = process.env.BALANCE_TRACE_CONTRACT_DIR || path.resolve(__dirname, '../../../simulator/target/capacity-trace-contract');
const file = path.resolve(__dirname, '../src/app/shared/control-chart-replay.ts');
const mod = new Module(file,module);
mod.paths = module.paths;
mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions:{module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2020}
}).outputText, file);
const {ControlChartReplay} = mod.exports;

const point = p => ({atMs:p.atMs, queuedBytes:p.queuedBytes, requested:p.requested, approved:p.approved, capacity:{ready:p.capacity.ready}});
test('read-ahead and exact drill-down agree on every plotted observation and selected model at the cursor', () => {
  for (const [fixture,nodeId] of [['mobility','Dű节点'], ['complete','one'], ['failed','one'], ['future-rejected','one'], ['unknown','one']]) {
    const runId = 's08a-contract';
    const session = new CapacityControlSession(path.join(fixtures,fixture),runId);
    const query = (cutoffMs,historyMs,extra) => session.query({runId,nodeId,cutoffMs,historyMs,...extra});
    const replay = new ControlChartReplay();
    replay.remember(structuredClone(query(100001,0,{includeChartWindow:true}).chartWindow));
    const boundaries = [9999999,100001,0,1,100000,100002,101001,...session.entries.flatMap(e => [e.atMs,e.atMs-1])].filter(t=>t>=0);
    for (const t of boundaries) for (const history of [0,2,90000]) {
      const expected = query(t,history);
      const display = replay.select(nodeId,t,history);
      assert.equal('chartWindow' in expected,false);
      assert.deepEqual(display.points,expected.series.map(point),fixture);
      assert.equal(display.truncated,expected.historyTruncated);
      assert.equal(display.decision?.atMs,expected.latest?.atMs);
      for (const [k,v] of Object.entries(display.decision?.workload ?? {})) {
        assert.equal(v,expected.latest.workload[k],k+' in '+fixture);
      }
    }
    const unknown=query(100001,0,{nodeId:'missing',includeChartWindow:true});
    assert.equal(unknown.chartWindow,undefined);
    assert.equal(replay.select('missing',100001,0),undefined);
    replay.clear();
    assert.equal(replay.select(nodeId,100001,0),undefined);
  }
});

test('long recordings page by node, retain history across page boundaries and never show future observations after a rewind', () => {
  const recorder = new RecordedControlCharts(), actuals = new Map([['east',[]],['west',[]]]);
  for (let t=1;t<=9000;t++) {
    recorder.addPlan({at_ms:t,nodes:['east','west'].map(node_id=>({node_id,workload_forecast:{status:'WARMING_UP'}}))});
    for (const [id,points] of actuals) points.push({atMs:t,queuedBytes:id==='east'?t:2*t,requested:1,approved:1,capacity:{ready:1}});
  }
  const replay = new ControlChartReplay();
  const second=recorder.window('east',4097,actuals);
  assert.equal(second.fromMs,4097);assert.equal(second.untilMs,8193);
  assert.deepEqual(second.nodes.map(n=>n.nodeId),['east']);
  replay.remember(second);
  assert.equal(replay.select('east',4096,0),undefined);
  assert.equal(replay.select('west',4097,30),undefined);
  assert.equal(replay.select('east',8193,30),undefined);
  const clipped = replay.select('east',4100,0);
  assert.equal(clipped.points.length,3000);assert.equal(clipped.truncated,true);
  assert.equal(clipped.points[0].atMs,1101);assert.equal(clipped.points.at(-1).queuedBytes,4100);
  for (const [id,t] of [['east',8990],['west',5000],['east',300],['west',6000],['east',4111]]) {
    replay.remember(recorder.window(id,t,actuals));
    const selection = replay.select(id,t,30);
    assert.deepEqual(selection.points,actuals.get(id).slice(t-31,t).map(point));
    assert.equal(selection.truncated,false);assert.equal(selection.decision.atMs,t);
  }
});

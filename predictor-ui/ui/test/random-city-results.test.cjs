const test=require('node:test'),assert=require('node:assert/strict');
const {build,csv}=require('../mobility-results');
const {fixture,csv:writeCsv}=require('./mobility-fixture.cjs');
function emptyCoverage(){
  const t=fixture({learning:false});
  t['run.properties']=t['run.properties'].replace('mobility_strategy=random_walk','mobility_strategy=random_city')
    .replace(/issued=\d+/,'issued=0').replace(/matched=\d+/,'matched=0')+'\nmovement_style=balanced\nmovement_algorithm=random-city-v1\n';
  for(const name of ['predictions.csv','evaluations.csv'])t[name]=t[name].split('\n')[0]+'\n';
  const observations=csv(t['observations.csv'],'observations.csv');
  observations.rows.forEach(o=>{o.current_node='NONE';o.previous_node='NONE';});
  t['observations.csv']=writeCsv(observations.rows,observations.head);
  const summary=csv(t['coverage_summary.csv'],'coverage_summary.csv');
  summary.rows.forEach(r=>{for(const k of ['evaluated','tp','fn','fp','tn'])r[k]=0;});
  t['coverage_summary.csv']=writeCsv(summary.rows,summary.head);return t;
}
test('natural movement can load a valid observation stream without coverage forecasts',()=>{
  const r=build(emptyCoverage(),'Synthetic disconnected device');
  assert.equal(r.predictions.length,0);assert.equal(r.evaluations.length,0);assert.equal(r.nodes.length,2);
});
test('empty coverage does not bypass recorded count and summary consistency',()=>{
  const t=emptyCoverage();t['run.properties']=t['run.properties'].replace('issued=0','issued=1');
  assert.throws(()=>build(t,'invalid count'),/does not match/);
});

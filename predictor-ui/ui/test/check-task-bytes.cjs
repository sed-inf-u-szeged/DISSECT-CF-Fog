'use strict';
// Real-run accounting check: pass a live journal and the completed output directory.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {readMobilityRun,csv}=require('../mobility-results');
const {LiveJournal}=require('../mobility-job');
async function checkTaskBytes(journalFile,directory) {
  const run=readMobilityRun(directory),journal=new LiveJournal();let before;
  do {before=journal.offset;await journal.read(journalFile);} while(before!==journal.offset);
  journal.verifyNodeLoad(run.nodeLoad);
  const rows=csv(fs.readFileSync(path.join(directory,'node_load.csv'),'utf8'),'node_load').rows;
  const byTime=new Map(),previous=new Map();let runningRows=0,partialTaskRows=0,liveRows=0;
  const size=Number(run.props.application_task_bytes);
  for(const row of rows) {
    const active=Number(row.running_task_bytes),done=Number(row.completed_task_bytes),count=Number(row.running_tasks);
    assert.ok(Number.isSafeInteger(active)&&active>=0&&Number.isSafeInteger(done)&&done>=0);
    assert.equal(active+done,Number(row.assigned_to_compute_bytes));
    assert.equal(count===0,active===0);assert.ok(done>=(previous.get(row.node)??0));previous.set(row.node,done);
    byTime.set(row.time_ms+'|'+row.node,row);
    if(active>0)runningRows++;
    if(active>0&&active<count*size)partialTaskRows++;
  }
  for(const event of journal.history.filter(e=>e.type==='LOAD'))for(const node of event.nodes) {
    const expected=byTime.get(event.time_ms+'|'+node.node);assert.ok(expected,'Missing event snapshot');
    for(const field of ['running_tasks','completed_tasks','running_task_bytes','completed_task_bytes'])assert.equal(node[field],Number(expected[field]),field);
    liveRows++;
  }
  const final=run.frames.at(-1).nodes,completed=final.reduce((sum,n)=>sum+n.completed_task_bytes,0);
  assert.ok(final.every(n=>n.running_task_bytes===0&&n.waiting_assignment_bytes===0));
  assert.equal(completed,Number(run.props.generated_bytes));assert.ok(runningRows>0&&partialTaskRows>0);
  return {status:'PASSED',run_id:run.nodeLoad.run_id,event_rows:rows.length,live_event_comparisons:liveRows,
    sample_rows:run.nodeLoad.nodes.reduce((sum,n)=>sum+n.samples.length,0),running_rows:runningRows,
    partial_task_rows:partialTaskRows,completed_input_bytes:completed,generated_bytes:Number(run.props.generated_bytes)};
}
module.exports={checkTaskBytes};
if(require.main===module)checkTaskBytes(process.argv[2],process.argv[3]).then(r=>console.log(JSON.stringify(r,null,2))).catch(e=>{console.error(e);process.exitCode=1;});

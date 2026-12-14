'use strict';
const fields=['running_task_bytes','completed_task_bytes'];
function taskBytes(row, assignedKey='assigned_to_compute_bytes', completedKey='completed_tasks') {
  const count=fields.filter(k=>Object.prototype.hasOwnProperty.call(row,k)).length;
  if(!count)return {};
  if(count!==fields.length)throw Error('Incomplete task byte counters');
  const result={};
  for(const k of fields){
    const raw=row[k],v=Number(raw);
    if(!['string','number'].includes(typeof raw) || String(raw).trim()==='' || !Number.isSafeInteger(v) || v<0)throw Error('Invalid task byte counter: '+k);
    result[k]=v;
  }
  if(row[assignedKey]!==undefined && result.running_task_bytes+result.completed_task_bytes!==Number(row[assignedKey]))throw Error('Task byte conservation failed');
  if(row.running_tasks!==undefined && (Number(row.running_tasks)===0)!==(result.running_task_bytes===0))throw Error('Running task count/bytes disagree');
  if(row[completedKey]!==undefined && (Number(row[completedKey])===0)!==(result.completed_task_bytes===0))throw Error('Completed task count/bytes disagree');
  return result;
}
module.exports={taskBytes};

/** Task input bytes; running input size is not completed processing progress. */
export function taskBytesLabel(value:number|null|undefined):string {
  return value==null ? 'Not recorded' : value.toLocaleString('en-US')+' B';
}
export interface TaskByteCounts {running_task_bytes?:number;completed_task_bytes?:number;}
export function liveTaskBytes(row:Record<string,unknown>):TaskByteCounts {
  const a=row['running_task_bytes'],b=row['completed_task_bytes'];
  if(a===undefined && b===undefined)return {};
  if(typeof a!=='number'||!Number.isSafeInteger(a)||a<0||typeof b!=='number'||!Number.isSafeInteger(b)||b<0)throw Error('Invalid task byte counters');
  if(typeof row['running_tasks']==='number' && (row['running_tasks']===0)!==(a===0))throw Error('Running count/bytes disagree');
  if(typeof row['completed_tasks']==='number' && (row['completed_tasks']===0)!==(b===0))throw Error('Completed count/bytes disagree');
  return {running_task_bytes:a,completed_task_bytes:b};
}

import {liveTaskBytes,taskBytesLabel} from './task-bytes';
describe('Task byte display',()=>{
  it('distinguishes an unrecorded legacy counter from a measured zero',()=>{
    expect(taskBytesLabel(undefined)).toBe('Not recorded');expect(taskBytesLabel(0)).toBe('0 B');
    expect(taskBytesLabel(1234)).toBe('1,234 B');expect(liveTaskBytes({})).toEqual({});
  });
  it('retains real input sizes without deriving them from task counts',()=>{
    expect(liveTaskBytes({running_tasks:1,completed_tasks:2,running_task_bytes:37,completed_task_bytes:412})).toEqual({running_task_bytes:37,completed_task_bytes:412});
  });
  it('rejects partial, invalid and contradictory live counters',()=>{
    for(const row of [{running_task_bytes:0},{running_task_bytes:NaN,completed_task_bytes:0},
      {running_tasks:0,running_task_bytes:4,completed_task_bytes:0},
      {completed_tasks:1,running_task_bytes:0,completed_task_bytes:0}])expect(()=>liveTaskBytes(row)).toThrow();
  });
});

import {CommonModule} from '@angular/common';
import {Component,Input,OnChanges} from '@angular/core';
import {ControlExecution,ControlVm} from '../../shared/NodeControl';
import {byteText,memoryText,timeText} from '../../shared/node-control-display';
import {estimatedTaskFraction} from '../../shared/vm-task-progress';
@Component({selector:'app-vm-execution',standalone:true,imports:[CommonModule],
 templateUrl:'./vm-execution.component.html',styleUrls:['./vm-execution.component.scss']})
export class VmExecutionComponent implements OnChanges {
 @Input() compact=false;
 @Input() execution?:ControlExecution|null;
 @Input() replayTime = 0;
 readonly estimate = estimatedTaskFraction;
 instances: ControlVm[] = [];
 workingCount = 0;
 ngOnChanges(): void {
   const recorded = this.execution?.instances ?? [];
   const working = recorded.filter(vm => vm.allocated && vm.busy);
   this.workingCount = working.length;
   this.instances = [...working, ...recorded.filter(vm => !vm.allocated || !vm.busy)];
 }
 readonly memory=memoryText; readonly bytes=byteText;readonly minutes=timeText;
 status(v:ControlVm):string {return v.task?.completedAtMs!=null?'Task completed':v.draining?'Draining':!v.allocated?'Unallocated':!v.ready?'Starting / not ready':v.busy?'Busy':'Idle';}
 trackVm(_index:number,v:ControlVm):string {return v.applicationId+'/'+v.id;}
}

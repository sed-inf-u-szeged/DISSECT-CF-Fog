import {hiddenForScope,scopeMatches} from '../../shared/model-view-scope';
import {CommonModule} from '@angular/common';
import {Component,Input,OnChanges} from '@angular/core';
import {FormsModule} from '@angular/forms';
import {MobilityMethod} from '../../shared/MobilityRun';
import {POSITION_COLORS,PositionErrorPoint,positionErrorView} from '../../shared/position-errors';

@Component({selector:'app-position-errors',standalone:true,imports:[CommonModule,FormsModule],
  templateUrl:'./position-errors.component.html',styleUrls:['./position-errors.component.scss']})
export class PositionErrorsComponent implements OnChanges {
  @Input() chartRows:PositionErrorPoint[]=[];
  @Input() comparisonRows:PositionErrorPoint[]=[];
  @Input() methods:MobilityMethod[]=['HoldPosition','ConstantVelocity','LSTM'];
  @Input() modelScope='all';
  private previousScope='';
  private knownMethods=new Set<string>();
  @Input() time=0;
  @Input() device=0;
  colors=POSITION_COLORS;
  hidden=new Set<MobilityMethod>();
  version='';minutes=0;versions:string[]=[];
  view=positionErrorView([],[],this.methods,0);
  private previousDevice=0;
  expanded=false;
  focus?:{time:number;x:number;rows:PositionErrorPoint[]};
  private focusTimes:number[]=[];
  private focusRows=new Map<number,PositionErrorPoint[]>();
  ngOnChanges():void {
    if(this.previousScope!==this.modelScope){this.hidden=hiddenForScope(this.methods,this.modelScope);this.previousScope=this.modelScope;}
    else for(const method of this.methods)if(!this.knownMethods.has(method)&&!scopeMatches(method,this.modelScope))this.hidden.add(method);
    this.knownMethods=new Set(this.methods);
    if(this.device!==this.previousDevice){this.version='';this.previousDevice=this.device;}
    this.versions=[...new Set(this.comparisonRows.filter(p=>p.target_ms<=this.time&&p.model==='LSTM').map(p=>p.model_version))].filter(Boolean);
    if(!this.versions.includes(this.version))this.version='';
    this.refresh();
  }
  refresh():void {
    this.view=positionErrorView(this.chartRows,this.comparisonRows,this.methods,this.time,this.version,this.minutes,this.hidden);
    this.focus=undefined;this.focusRows.clear();
    for(const row of this.view.rows)if(this.methods.includes(row.model)&&!this.hidden.has(row.model)) {
      const rows=this.focusRows.get(row.target_ms)??[];rows.push(row);this.focusRows.set(row.target_ms,rows);
    }
    this.focusTimes=[...this.focusRows.keys()].sort((a,b)=>a-b);
  }
  focusTarget(index:number):void {
    const time=this.focusTimes[Math.max(0,Math.min(index,this.focusTimes.length-1))];
    this.focus=time===undefined?undefined:{time,x:100*(time-this.view.start)/(this.view.end-this.view.start),rows:this.focusRows.get(time)!};
  }
  inspectPointer(event:MouseEvent):void {
    const box=(event.currentTarget as HTMLElement).getBoundingClientRect();
    if(!box.width || !this.focusTimes.length)return;
    const t=this.view.start+Math.max(0,Math.min(1,(event.clientX-box.left)/box.width))*(this.view.end-this.view.start);
    let lo=0,hi=this.focusTimes.length;
    while(lo<hi){const mid=(lo+hi)>>>1;if(this.focusTimes[mid]<t)lo=mid+1;else hi=mid;}
    if(lo>0&&(lo===this.focusTimes.length||t-this.focusTimes[lo-1]<=this.focusTimes[lo]-t))lo--;
    this.focusTarget(lo);
  }
  inspectKey(event:KeyboardEvent):void {
    if(event.key==='Escape'){this.focus=undefined;this.expanded=false;return;}
    if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
    event.preventDefault();
    const current=this.focus?this.focusTimes.indexOf(this.focus.time):-1;
    this.focusTarget(event.key==='Home'?0:event.key==='End'?this.focusTimes.length-1:current<0?0:current+(event.key==='ArrowLeft'?-1:1));
  }
  toggle(model:MobilityMethod):void {this.hidden.has(model)?this.hidden.delete(model):this.hidden.add(model);this.refresh();}
}

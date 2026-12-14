import {CommonModule} from '@angular/common';
import {AfterViewInit,Component,ElementRef,Input,NgZone,OnChanges,OnDestroy,ViewChild} from '@angular/core';
import Chart from '../../shared/replay-charts';
import {LoadNode} from '../../shared/NodeLoadRun';
import {controlQueueTimeline} from '../../shared/control-queue-timeline';
import {LOAD_CHART_COLORS, LoadCanvasPoint} from '../../shared/node-load-chart';
import {ControlCurve} from '../../shared/control-forecast-curve';
import {ControlChartDecision,ControlChartPoint} from '../../shared/NodeControl';
import {controlPlotBounds,byteText,axisMinutes} from '../../shared/node-control-display';
@Component({selector:'app-control-history-chart',standalone:true,imports:[CommonModule],
  template:`<div class="chart" [class.compact]="compact"><canvas #canvas role="img" [attr.aria-label]="kind==='queue'?'Observed queue and recorded control forecast':'Requested, approved and ready compute VMs'">Recorded control history. Exact values are available in the decision summary and history table.</canvas></div>`,
  styles:[`:host{display:block;min-width:0}.chart{position:relative;height:390px;min-width:0}.chart.compact{height:232px}`]})
export class ControlHistoryChartComponent implements AfterViewInit,OnChanges,OnDestroy {
  @Input() compact=false;
  @Input() forecastCurve?:ControlCurve;
  @Input() queueNode?:LoadNode;
  @Input() sampleInterval=60000;
  @Input() points:ControlChartPoint[]=[];@Input() time=0;@Input() historyMs=1800000;
  @Input() decision?:ControlChartDecision|null;@Input() kind:'queue'|'capacity'='queue';
  @ViewChild('canvas') canvas?:ElementRef<HTMLCanvasElement>;
  private chart?:Chart;
  constructor(private zone:NgZone){}
  ngAfterViewInit(){this.draw();}ngOnChanges(){if(this.canvas)this.draw();}
  ngOnDestroy(){this.zone.runOutsideAngular(()=>this.chart?.destroy());}
  private draw(){this.zone.runOutsideAngular(()=>{
    if(!this.canvas)return;
    const visible=this.points.filter(v=>v.atMs<=this.time);
    const p=controlPlotBounds(visible,this.time,this.kind,this.decision,this.historyMs);
    const series=(label:string,color:string,pick:(v:ControlChartPoint)=>number,dash:number[]=[])=>({label,
      data:visible.map(v=>({x:v.atMs/60000,y:pick(v)})),borderColor:color,backgroundColor:color,
      borderWidth:1.5,borderDash:dash,pointRadius:visible.length===1?2:0,pointHoverRadius:3,
      // Retain the earlier observed value until the next sample timestamp.
      stepped:'before' as const,spanGaps:false});
    const datasets:any[]=[];
    if(this.kind==='capacity') {
      datasets.push(series('Ready VMs','#ffd174',v=>v.capacity.ready),series('Approved target','#77cdb9',v=>v.approved,[5,3]),
        series('Requested target','#9995f5',v=>v.requested,[3,3]));
    } else {
      const timeline=controlQueueTimeline(this.queueNode,this.sampleInterval,this.decision,this.forecastCurve,visible,this.time,this.historyMs);
      p.from=timeline.start; p.to=timeline.end; p.top=timeline.top;
      const loadSeries=(label:string,data:LoadCanvasPoint[],color:string,dash:number[]=[])=>({
        label,data,borderColor:color,backgroundColor:color,borderWidth:1.75,borderDash:dash,spanGaps:false,
        pointRadius:(context:{raw:LoadCanvasPoint})=>context.raw?.isolated?2.5:0,pointHoverRadius:4
      });
      if(timeline.hasSamples) datasets.push(loadSeries('Observed queue · workload samples',timeline.actual,LOAD_CHART_COLORS.actual));
      if(!timeline.hasSamples || timeline.checkpoints.length) datasets.push({
        ...series('Observed queue · control snapshots', timeline.hasSamples?'#74c5bc':LOAD_CHART_COLORS.actual, v=>v.queuedBytes),
        data:timeline.checkpoints.map(v=>({x:v.atMs/60000,y:v.queuedBytes})),pointRadius:timeline.checkpoints.length===1?2.5:0
      });
      if(timeline.earlier.length) datasets.push(loadSeries('Earlier prediction',timeline.earlier,LOAD_CHART_COLORS.test,[6,3]));
      if(timeline.future.length) datasets.push(loadSeries('Future prediction',timeline.future,LOAD_CHART_COLORS.future,[3,3]));
      if(timeline.target) datasets.push({label:'Control target',data:[timeline.target],borderColor:'#ffffff',backgroundColor:'#ba86e3',
        pointStyle:'rectRot',pointBorderWidth:1.25,order:-1,showLine:false,pointRadius:5});
    }
    // User legend choices survive timeline updates; a changed chart kind starts a new set.
    const hidden=new Map(this.chart?.data.datasets.map((d,i)=>[d.label,!this.chart!.isDatasetVisible(i)]));
    datasets.forEach(d=>d.hidden=hidden.get(d.label)??false);
    const now=this.time/60000;
    const annotations:Record<string,any>={replay:{type:'line',xMin:now,xMax:now,
      borderColor:LOAD_CHART_COLORS.actual,borderWidth:1,borderDash:[3,5],adjustScaleRange:false,
      label:{display:this.kind==='queue',content:'Replay time',position:'end',color:'#ffd174',backgroundColor:'#26262d',font:{size:10}}}};
    if(this.kind==='queue' && datasets.some(d=>d.label==='Future prediction')) {
      annotations['futureArea']={type:'box',xMin:now,xMax:p.to/60000,backgroundColor:'#ef5b7d0c',
        borderWidth:0,drawTime:'beforeDatasetsDraw',adjustScaleRange:false};
    }
    const options:any={responsive:true,maintainAspectRatio:false,animation:false,
      interaction:{mode:'nearest',intersect:false},
      plugins:{legend:{position:'bottom',labels:{color:'#b8c1d1',font:{size:11},boxWidth:18,boxHeight:2}},
        annotation:{annotations},
        tooltip:{callbacks:{title:(items:any[])=>`Simulation time ${Number(items[0]?.parsed.x).toFixed(2)} min`,
          afterLabel:(item:any)=>item.raw?.origin==null?'':'Issued '+axisMinutes(item.raw.origin/60000)+' min · '+item.raw.version,
          label:(item:any)=>`${item.dataset.label}: ${this.kind==='queue'?byteText(item.parsed.y):item.parsed.y+' VMs'}`}}},
      scales:{x:{type:'linear',min:p.from/60000,max:p.to/60000,grid:{color:'#ffffff08'},
        ticks:{color:'#a8abb8',maxTicksLimit:7,font:{size:10},callback:axisMinutes},title:{display:true,text:'Simulation time (min)',color:'#a8abb8',font:{size:10}}},
        y:{min:0,max:p.top,title:{display:true,text:this.kind==='capacity'?'VMs':'Queued data',color:'#b8c1d1',font:{size:10}},grid:{color:'#ffffff0d'},ticks:{color:'#a8abb8',maxTicksLimit:4,precision:this.kind==='capacity'?0:undefined,
          stepSize:this.kind==='capacity'?Math.max(1,Math.ceil(p.top/4)):undefined,font:{size:10},
          callback:(v:number)=>this.kind==='queue'?byteText(v):Number.isInteger(v)?String(v):''}}}};
    if(this.chart){this.chart.data.datasets=datasets;this.chart.options=options;this.chart.update('none');}
    else this.chart=new Chart(this.canvas.nativeElement,{type:'line',data:{datasets},options});
  });}
}

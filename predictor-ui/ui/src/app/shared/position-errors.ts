import {MobilityMethod, PositionEvaluation} from './MobilityRun';
import {MobilityLiveEvent} from './MobilityJob';

export type PositionErrorPoint = Pick<PositionEvaluation,'model'|'model_version'|'origin_ms'|'target_ms'|'position_error_m'|'predict_wall_ms'>;
const key=(p:PositionErrorPoint)=>`${p.model}|${p.origin_ms}|${p.target_ms}`;
const target=(p:PositionErrorPoint)=>`${p.origin_ms}|${p.target_ms}`;
export const POSITION_COLORS:Record<MobilityMethod,string>={HoldPosition:'#ffd174',ConstantVelocity:'#65c7c1',LSTM:'#ff7395','IMM/Kalman':'#c49af3',XGBoost:'#a7d976',TCN:'#8fa9ff',GRU:'#e3ae72',PatchTST:'#c7b9ff'};

/** Retain actual evaluations, not recomputed errors or future target coordinates. */
export class LivePositionErrors {
  private devices=new Map<number,{chart:Map<string,PositionErrorPoint>;comparison:Map<string,PositionErrorPoint>}>();
  accept(event:MobilityLiveEvent):void {
    if(event.type!=='FRAME'||event.device_id===undefined||event.time_ms===undefined)return;
    const bucket=this.devices.get(event.device_id)??{chart:new Map(),comparison:new Map()};
    const put=(map:Map<string,PositionErrorPoint>,p:PositionErrorPoint)=>{
      if(!Number.isFinite(p.position_error_m)||!Number.isFinite(p.origin_ms)||!Number.isFinite(p.target_ms)||p.position_error_m<0||p.target_ms>event.time_ms!||p.origin_ms>=p.target_ms)return;
      map.set(key(p),{...p});
    };
    for(const p of event.baselines?.evaluations??[])put(bucket.chart,p);
    for(const p of event.lifecycle?.evaluations??[]){put(bucket.comparison,p);if(p.model==='LSTM')put(bucket.chart,p);}
    for(const p of event.comparison?.latest??[]){
      const point:PositionErrorPoint={...p,origin_ms:p.target_ms-60000,model_version:p.model_version??''};
      put(bucket.chart,point);put(bucket.comparison,point);
    }
    this.devices.set(event.device_id,bucket);
  }
  rows(device:number):{chart:PositionErrorPoint[];comparison:PositionErrorPoint[]} {
    const d=this.devices.get(device),sort=(rows:PositionErrorPoint[])=>rows.sort((a,b)=>a.target_ms-b.target_ms);
    return {chart:sort([...(d?.chart.values()??[])]),comparison:sort([...(d?.comparison.values()??[])])};
  }
}

export function positionErrorView(chart:PositionErrorPoint[],comparisons:PositionErrorPoint[],methods:MobilityMethod[],time:number,version='',minutes=0,hidden=new Set<MobilityMethod>()) {
  const valid=(p:PositionErrorPoint)=>p.target_ms<=time&&Number.isFinite(p.position_error_m)&&p.position_error_m>=0;
  const compared=comparisons.filter(p=>valid(p)&&(!version||p.model_version===version));
  const versionTargets=new Set(compared.map(target));
  const history=chart.filter(p=>valid(p)&&(!version||p.model_version===version||(['HoldPosition','ConstantVelocity'].includes(p.model)&&versionTargets.has(target(p))))).sort((a,b)=>a.target_ms-b.target_ms);
  const start=minutes?Math.max(0,time-minutes*60000):Math.min(history[0]?.target_ms??time,time);
  const end=Math.max(start+60000,time),rows=history.filter(p=>p.target_ms>=start);
  const groups=methods.map(model=>new Set(compared.filter(p=>p.model===model).map(target)));
  const shared=new Set([...(groups[0]??[])].filter(t=>groups.every(g=>g.has(t))));
  let largest=0;for(const p of rows)if(!hidden.has(p.model))largest=Math.max(largest,p.position_error_m);
  const unit=largest?10**Math.floor(Math.log10(largest)):1,maximum=largest?Math.ceil(largest/unit)*unit:1;
  const stats=methods.map(model=>{
    const values=compared.filter(p=>p.model===model&&shared.has(target(p)));
    const latest=history.filter(p=>p.model===model).at(-1);
    const inference=values.filter(p=>p.predict_wall_ms!==undefined);
    return {model,latest,count:values.length,mean:values.length?values.reduce((s,p)=>s+p.position_error_m,0)/values.length:null,
      rmse:values.length?Math.sqrt(values.reduce((s,p)=>s+p.position_error_m**2,0)/values.length):null,
      inference:inference.length?inference.reduce((s,p)=>s+p.predict_wall_ms!,0)/inference.length:null};
  });
  const paths=methods.map(model=>{
    const points=rows.filter(p=>p.model===model),x=(t:number)=>100*(t-start)/(end-start),y=(v:number)=>100*(1-v/maximum);
    return {model,path:points.map((p,i)=>`${i&&points[i-1].model_version===p.model_version&&p.target_ms-points[i-1].target_ms<=60000?'L':'M'}${x(p.target_ms)},${y(p.position_error_m)}`).join(' '),
      last:points.length?{x:x(points.at(-1)!.target_ms),y:y(points.at(-1)!.position_error_m)}:undefined};
  });
  return {start,end,maximum,rows,stats,paths,hasHistory:history.length>0,shared:shared.size};
}

import {ControlChartDecision} from './NodeControl';
import {LoadForecast,NodeLoadRun} from './NodeLoadRun';
export interface ControlCurve {points:{atMs:number;value:number}[];label:string;note:string;}
const cache=new WeakMap<NodeLoadRun,Map<string,LoadForecast[]>>();
const key=(node:string,model:string,version:string,origin:number)=>JSON.stringify([node,model,version,origin]);
/** Read a saved issued block only after its identity and control point agree. Never reselect a model. */
export function controlForecastCurve(run:NodeLoadRun|undefined,node:string,decision:ControlChartDecision|null|undefined,cutoff:number):ControlCurve {
  const empty={points:[],label:'Recorded forecast',note:''};
  const f=decision?.workload;
  if(!decision||decision.atMs>cutoff||!f||f.status!=='AVAILABLE'||f.queuedBytes==null||f.targetMs==null||!f.model||f.originMs==null||f.selectedAtMs==null)return empty;
  const label=f.model+(f.version?' '+f.version:'')+' · recorded forecast';
  const fallback={points:[{atMs:f.targetMs,value:f.queuedBytes}],label,note:'Only the recorded control target is available; no matching issued curve was found.'};
  if(f.originMs>f.selectedAtMs||f.selectedAtMs>decision.atMs)return empty;
  if(!run||f.publishedAtMs==null||f.publishedAtMs<f.originMs||f.publishedAtMs>f.selectedAtMs)return fallback;
  let index=cache.get(run);
  if(!index){index=new Map();for(const n of run.nodes)for(const p of [...n.baseline,...n.predictions]){
    const k=key(n.node_id,p.model,p.version,p.origin_ms);if(!index.has(k))index.set(k,[]);index.get(k)!.push(p);
  }cache.set(run,index);}
  const rows=index.get(key(node,f.model,f.version??'',f.originMs))??[];
  const points=new Map<number,number>();
  for(const p of rows){
    if(p.node_id!==node||p.target_ms<=f.originMs||!Number.isFinite(p.predicted_bytes)||p.predicted_bytes<0)return fallback;
    if(points.has(p.target_ms)&&points.get(p.target_ms)!==p.predicted_bytes)return fallback;
    points.set(p.target_ms,p.predicted_bytes);
  }
  const recorded=points.get(f.targetMs);
  if(recorded==null||Math.abs(recorded-f.queuedBytes)>1e-6*Math.max(1,Math.abs(recorded),Math.abs(f.queuedBytes)))return fallback;
  return {points:[...points].sort((a,b)=>a[0]-b[0]).map(([atMs,value])=>({atMs,value})),label,
    note:'Saved issued forecast from the model used at this decision. The marked control target is one point in this block.'};
}

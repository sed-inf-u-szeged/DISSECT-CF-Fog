import {ControlDecision, ControlChartDecision, ControlChartPoint, ControlMeasure} from './NodeControl';
export function clearanceText(value:ControlMeasure):string {
  if (value.status==='UNBOUNDED') return 'No finite clearance time';
  return value.status==='FINITE' && value.value!=null ? timeText(value.value) : 'Unavailable';
}
export function allocationLimitText(reasons:string[]):string {
  const compute=reasons.includes('COMPUTE_BUDGET_LIMIT'), memory=reasons.includes('MEMORY_BUDGET_LIMIT');
  if (compute && memory) return 'Shared compute and memory budgets limited approval.';
  if (compute) return 'The shared compute budget limited approval.';
  if (memory) return 'The shared memory budget limited approval.';
  if (reasons.includes('NO_RECLAIMABLE_CAPACITY')) return 'No eligible idle capacity could be reclaimed.';
  if (reasons.includes('WAITING_FOR_RELEASE')) return 'A reservation was still waiting for release.';
  return '';
}
export function timeText(ms:number|null|undefined):string { return ms==null?'—':(ms/60000).toFixed(2)+' min'; }
export function axisMinutes(value:number|string):string {
  const n=Number(value);
  return Number.isFinite(n)?Number(n.toFixed(2)).toLocaleString('en-US',{maximumFractionDigits:2}):'—';
}
export function byteText(bytes:number|null|undefined):string {
  if(bytes==null)return 'Not available';
  const u=bytes>=1e9?['GB',1e9]:bytes>=1e6?['MB',1e6]:bytes>=1000?['kB',1000]:['B',1];
  return (bytes/(u[1] as number)).toLocaleString('en-US',{maximumFractionDigits:2})+' '+u[0];
}
const gibibyte = 1024 ** 3;
const memoryNumber = new Intl.NumberFormat('en-US', {maximumFractionDigits: 2});
export function memoryText(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes)) return '—';
  if (bytes > 0 && bytes < gibibyte / 100) return '<0.01 GiB';
  return memoryNumber.format(bytes / gibibyte) + ' GiB';
}
export function cityText(id:string):string {return id.replace(/_(fog[12]|cloud)$/,'');}
export function forecastText(status:string):string {
  const names:Record<string,string>={AVAILABLE:'Recorded forecast',NOT_OBSERVED:'No forecast recorded',
    WARMING_UP:'Forecast not yet available',UPDATING:'Model updating',DISABLED:'Prediction disabled',
    SAMPLING_ENDED:'Prediction sampling ended',FAILED:'Prediction failed',AFTER_CUTOFF:'Not available at this time',
    EXPIRED:'Forecast expired',OUTSIDE_HORIZON:'Outside the control horizon',IDENTITY_MISMATCH:'Forecast identity mismatch'};
  return names[status]??status;
}
export function terminalRelease(d:ControlDecision|null|undefined):boolean {
  // Sampling end alone is insufficient: use the node's recorded terminal scope.
  return !!d && d.applied && !d.finished && d.samplingEnded && d.producersSettled===true
    && d.terminalNode===true && !!d.actual;
}
export function decisionText(d:ControlDecision):string {
  if(d.applied && d.finished){
    const parts=['Control recording finished. Last recorded request / approved target: '+d.requested+' / '+d.approved+' VMs.'];
    if(d.actual){
      const c=d.actual.capacity;
      parts.push('Observed capacity: '+c.ready+' ready, '+c.draining+' draining, '+c.notReady+' not ready.');
    }
    parts.push('The saved target is historical; it is not a new request to start VMs after completion.');
    return parts.join(' ');
  }
  if(terminalRelease(d)){
    const c=d.actual!.capacity;
    return 'Prediction sampling ended. This node is in terminal resource release: '+c.ready+' ready, '+c.draining+' draining, '+c.notReady+' not ready. '
      +'Saved request / approval: '+d.requested+' / '+d.approved+' VMs. Control completion is not yet confirmed.';
  }
  const change=d.approved>d.before.capacity.reserved?'Increase':d.approved<d.before.capacity.reserved?'Reduce':'Keep';
  const parts=[change+' the compute capacity target to '+d.approved+'.'];
  if(d.mobility.expectedConnectionArrivals>0)parts.push(d.mobility.expectedConnectionArrivals+' expected connection arrival(s) support preparing capacity.');
  if(d.workload.queuedBytes!==null)parts.push('The selected workload model predicted '+byteText(d.workload.queuedBytes)+' queued at '+timeText(d.workload.targetMs)+'.');
  else parts.push(forecastText(d.workload.status)+'.');
  if(d.allocationReasons.includes('IDLE_CAPACITY_RECLAIMED'))
    parts.push('Idle capacity is being released for another node with an actual waiting queue.');
  else if(d.allocationReasons.includes('STARVATION_RECLAIM_PENDING'))
    parts.push('Waiting for idle capacity at another node to be released; that budget is not available yet.');
  else if(d.allocationReasons.includes('NO_RECLAIMABLE_CAPACITY'))
    parts.push('No eligible idle capacity can currently satisfy this waiting queue within the shared budget.');
  else if(d.requested>d.approved)parts.push('The requested '+d.requested+' could not all be approved within the recorded constraints.');
  if(!d.estimable)parts.push('Demand could not be estimated; inspect the recorded reason.');
  if(!d.applied)parts.push('Execution is not confirmed by an APPLIED record.');
  else if(d.actual && d.actual.capacity.ready<d.approved)parts.push('Ready capacity is still below the approved target.');
  return parts.join(' ');
}
export interface Plot {
  from:number;to:number;max:number;path:string;secondary:string;third:string;
  forecast:{x:number;y:number;value:number;atMs:number}|null;replayX:number;last:{x:number;y:number}|null;
  ticks:{value:number;y:number}[];labels:{atMs:number;x:number}[];
}
export function controlPlotBounds(points:ControlChartPoint[],cutoff:number,kind:'queue'|'capacity',decision?:ControlChartDecision|null,historyMs=0) {
  const prediction=kind==='queue'?decision?.workload:null;
  let from=historyMs>0?Math.max(0,cutoff-historyMs):(points[0]?.atMs??decision?.atMs??cutoff);
  const forecast=prediction?.queuedBytes!=null&&prediction.targetMs!==null&&prediction.targetMs>=from?{value:prediction.queuedBytes,atMs:prediction.targetMs}:null;
  let to=Math.max(cutoff,points[points.length-1]?.atMs??cutoff,prediction?.targetMs??0);
  if(from===to)from=Math.max(0,from-60000);
  if(from===to)to=from+60000;
  const values=points.flatMap(p=>kind==='queue'?[p.queuedBytes]:[p.capacity.ready,p.approved,p.requested]);
  let top=Math.max(1,forecast?.value??0,...values);
  if(kind==='capacity')top=Math.ceil(top);else {const magnitude=10**Math.floor(Math.log10(top));top=Math.ceil(top/magnitude)*magnitude;}
  return {from,to,top,forecast};
}
export function buildPlot(points:ControlChartPoint[],cutoff:number,kind:'queue'|'capacity',decision?:ControlChartDecision|null,historyMs=0):Plot {
  const {from,to,top,forecast}=controlPlotBounds(points,cutoff,kind,decision,historyMs);
  const x=(t:number)=>48+(t-from)/(to-from)*616, y=(v:number)=>180-v/top*150;
  const path=(pick:(p:ControlChartPoint)=>number)=>points.map((p,i)=>
    i===0?'M'+x(p.atMs).toFixed(2)+','+y(pick(p)).toFixed(2):'H'+x(p.atMs).toFixed(2)+'V'+y(pick(p)).toFixed(2)).join('');
  return {from,to,max:top,path:path(p=>kind==='queue'?p.queuedBytes:p.capacity.ready),
    secondary:kind==='capacity'?path(p=>p.approved):'',third:kind==='capacity'?path(p=>p.requested):'',
    forecast:forecast?{...forecast,x:x(forecast.atMs),y:y(forecast.value)}:null,replayX:x(cutoff),
    last:points.length?{x:x(points[points.length-1].atMs),y:y(kind==='queue'?points[points.length-1].queuedBytes:points[points.length-1].capacity.ready)}:null,
    ticks:[...new Set([0,kind==='capacity'?Math.floor(top/2):top/2,top])].map(value=>({value,y:y(value)})),
    labels:[0,0.5,1].map(f=>({atMs:from+(to-from)*f,x:48+616*f}))};
}

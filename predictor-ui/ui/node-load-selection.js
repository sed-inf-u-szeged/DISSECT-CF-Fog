'use strict';
// Recompute schema-3 selection from historical forecasts. Saved score rows are evidence, not inputs.
const BASELINES=['LR','SeasonalNaive32','ARIMA'];
const id=p=>p.model+'@'+p.version;
const key=p=>p.origin_index+','+p.target_index;
function check(ok,message){if(!ok)throw Error('Load selection: '+message);}
function equal(a,b){
  if(typeof b==='number')return typeof a==='number'&&Number.isFinite(a)&&Math.abs(a-b)<=1e-7+1e-8*Math.abs(b);
  if(Array.isArray(b))return Array.isArray(a)&&a.length===b.length&&a.every((v,i)=>equal(v,b[i]));
  if(b&&typeof b==='object')return a&&typeof a==='object'&&Object.keys(a).length===Object.keys(b).length&&Object.keys(b).every(k=>equal(a[k],b[k]));
  return a===b;
}
function auditSelection(nodes,summary,evidence,skips){
  check(summary.selection_policy==='aligned-baseline-v1'&&summary.zero_training_policy==='SKIP_ALL_ZERO_WINDOW','unknown policy');
  const rows=new Map();
  for(const row of evidence){const k=row.node_id+'/'+row.selection_index;check(!rows.has(k),'duplicate evidence');rows.set(k,row);}
  let count=0;
  for(const n of nodes){
    const forecasts=new Map();
    for(const p of [...n.baseline,...n.predictions]){if(!forecasts.has(id(p)))forecasts.set(id(p),new Map());forecasts.get(id(p)).set(key(p),p);}
    let previous=null,eventIndex=0;const qualified=new Set();
    for(const selection of n.selections){
      const index=selection.selection_ms/60000;
      while(eventIndex<n.events.length&&n.events[eventIndex].sample_index<=index){
        const e=n.events[eventIndex++];
        if(e.event==='QUALIFIED')qualified.add(id(e));
        if(['REJECTED','DEGRADED','FALLBACK'].includes(e.event))qualified.delete(id(e));
      }
      const available=new Map(),windows=new Map();
      for(const [name,values]of forecasts){
        const all=[...values.values()];
        const next=all.filter(p=>p.target_index===index+1&&p.origin_index<=index).sort((a,b)=>b.origin_index-a.origin_index)[0];
        if(next)available.set(name,next);
        if(qualified.has(name)&&summary.profile==='candidate'&&next){
          const matured=all.filter(p=>p.target_index<=index).sort((a,b)=>a.target_index-b.target_index);
          if(matured.length>=64&&matured.at(-1).target_index===index){
            const last=matured.slice(-64);
            const hits=last.filter(p=>Math.abs(p.predicted_bytes-n.samples[p.target_index].value)<=Math.max(.1,summary.quality_policy.relative_tolerance*n.samples[p.target_index].value)).length;
            check(hits>=52,'ineligible neural candidate');
            windows.set(name,last.map(p=>({origin_index:p.origin_index,target_index:p.target_index})));
          }
        }
      }
      const eligible=[...windows.keys()].sort(),anchor=eligible.includes(previous)?previous:eligible[0]??null;
      let keys=[];
      if(anchor)keys=windows.get(anchor);
      else{
        let origin=-1;
        for(const [name,values]of forecasts)if(BASELINES.includes(name.split('@')[0]))for(const p of values.values())if(p.origin_index+64<=index)origin=Math.max(origin,p.origin_index);
        if(origin>=0)keys=Array.from({length:64},(_,i)=>({origin_index:origin,target_index:origin+i+1}));
      }
      let compared=[];
      for(const name of [...BASELINES.map(m=>m+'@online-v1'),...eligible]){
        if(!available.has(name)||eligible.includes(name)&&!equal(windows.get(name),keys)||keys.length!==64)continue;
        const values=forecasts.get(name);if(!values||keys.some(k=>!values.has(key(k))))continue;
        let hits=0,absolute=0,squared=0;
        for(const k of keys){const actual=n.samples[k.target_index].value,error=Math.abs(values.get(key(k)).predicted_bytes-actual);absolute+=error;squared+=error*error;if(error<=Math.max(.1,summary.quality_policy.relative_tolerance*actual))hits++;}
        compared.push({model:name.split('@')[0],version:name.split('@')[1],metrics:{matched:64,hits,within_tolerance_percent:hits*100/64,mae_bytes:absolute/64,rmse_bytes:Math.sqrt(squared/64)}});
      }
      if(!compared.some(p=>BASELINES.includes(p.model)))compared=compared.filter(p=>BASELINES.includes(p.model));
      const ranked=[...compared].sort((a,b)=>{
        let result=b.metrics.hits-a.metrics.hits;
        for(const f of ['rmse_bytes','mae_bytes'])if(!result&&Math.abs(a.metrics[f]-b.metrics[f])>1e-9*Math.max(1,a.metrics[f],b.metrics[f]))result=a.metrics[f]-b.metrics[f];
        const priority=p=>BASELINES.includes(p.model)?BASELINES.indexOf(p.model):3;
        return result||priority(a)-priority(b)||(id(a)<id(b)?-1:id(a)>id(b)?1:0);
      });
      const name=ranked.length?id(ranked[0]):['LR','ARIMA','SeasonalNaive32'].map(m=>m+'@online-v1').find(m=>available.has(m));
      const p=available.get(name);check(p,'no causal forecast');
      const expected={policy:'aligned-baseline-v1',selection_index:index,selection_ms:index*60000,target_index:index+1,
        anchor,qualified_candidates:eligible,comparison_keys:keys,compared,reason:ranked.length?'BEST_ALIGNED_SCORE':'BASELINE_WITHOUT_COMPLETE_COMPARISON',
        selected:{model:p.model,version:p.version,origin_index:p.origin_index,lead_steps:p.lead_steps,predicted_bytes:p.predicted_bytes},run_id:summary.run_id,node_id:n.node_id};
      check(equal(rows.get(n.node_id+'/'+index),expected),'comparison evidence differs');
      check(id(selection)===name&&key(selection)===key(p)&&equal(selection.predicted_bytes,p.predicted_bytes),'winner differs');
      previous=name;count++;
    }
    const final=previous?(BASELINES.includes(previous.split('@')[0])?previous.split('@')[0]:previous.replace('@','-')):'LR';
    check(summary.final_selected[n.node_id]===final,'final selected differs');
  }
  check(count===rows.size,'extra evidence');
  const seen=new Set();
  for(const s of skips){
    const n=nodes.find(n=>n.node_id===s.node_id),k=s.node_id+'/'+s.model+'/'+s.sample_index;
    check(n&&summary.models.includes(s.model)&&s.run_id===summary.run_id&&!seen.has(k)&&s.reason==='ALL_ZERO_OBSERVED_WINDOW'
      &&Number.isInteger(s.sample_index)&&Number.isInteger(s.window_points)&&s.window_points>=287&&s.window_points<=4096
      &&s.sample_index>=s.window_points-1&&s.sample_index<n.samples.length
      &&n.samples.slice(s.sample_index-s.window_points+1,s.sample_index+1).every(p=>p.value===0),'false zero training skip');seen.add(k);
  }
}
module.exports={auditSelection};

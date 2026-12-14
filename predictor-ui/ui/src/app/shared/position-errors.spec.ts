import {LivePositionErrors,PositionErrorPoint,positionErrorView} from './position-errors';
import {MobilityMethod} from './MobilityRun';
import {MobilityLiveEvent} from './MobilityJob';

const methods:MobilityMethod[]=['HoldPosition','ConstantVelocity','LSTM','XGBoost'];
const point=(model:MobilityMethod,tick:number,error:number,version='v0001'):PositionErrorPoint=>({model,model_version:version,origin_ms:(tick-1)*60000,target_ms:tick*60000,position_error_m:error});
const series=(ticks:number[])=>ticks.flatMap(t=>methods.map((m,i)=>point(m,t,t*(i+1))));

describe('Position error history and shared evaluation',()=>{
  it('deduplicates repeated snapshots and keeps devices and candidate errors independent',()=>{
    const cache=new LivePositionErrors();
    const frame={type:'FRAME',device_id:0,time_ms:120000,baselines:{evaluations:[point('HoldPosition',2,5)]},
      lifecycle:{evaluations:[point('HoldPosition',2,5),point('ConstantVelocity',2,2),point('LSTM',2,3)]},
      comparison:{latest:[point('XGBoost',2,1)]}} as unknown as MobilityLiveEvent;
    cache.accept(frame);cache.accept(frame);
    cache.accept({...frame,device_id:1,lifecycle:{evaluations:[point('LSTM',2,99)]}} as MobilityLiveEvent);
    expect(cache.rows(0).chart.filter(p=>p.model==='LSTM').map(p=>p.position_error_m)).toEqual([3]);
    expect(cache.rows(0).comparison.length).toBe(4);
    expect(cache.rows(1).chart.find(p=>p.model==='LSTM')?.position_error_m).toBe(99);
    expect(cache.rows(9).chart).toEqual([]);
  });
  it('does not accept future, invalid or non-frame evaluation data',()=>{
    const cache=new LivePositionErrors();
    const frame={type:'FRAME',device_id:0,time_ms:120000,lifecycle:{evaluations:[point('LSTM',3,1),point('LSTM',2,-1),point('LSTM',1,NaN)]}} as unknown as MobilityLiveEvent;
    cache.accept(frame);cache.accept({...frame,type:'MOBILITY_STATUS'});
    expect(cache.rows(0).chart).toEqual([]);
  });
  it('scores only shared targets up to replay time and distinguishes the latest error from a mean',()=>{
    const data=series([1,2,3]);
    const view=positionErrorView(data,data,methods,120000);
    expect(view.shared).toBe(2);
    expect(view.stats[2].latest?.position_error_m).toBe(6);
    expect(view.stats[2].mean).toBe(4.5);
    expect(view.stats[2].rmse).toBeCloseTo(Math.sqrt(22.5),8);
    expect(view.rows.every(p=>p.target_ms<=120000)).toBeTrue();
  });
  it('keeps shared scores fixed when hiding a model or changing the chart range',()=>{
    const data=series([1,2,120]);
    const all=positionErrorView(data,data,methods,120*60000);
    const last=positionErrorView(data,data,methods,120*60000,'',30,new Set<MobilityMethod>(['LSTM']));
    expect(last.rows.length).toBe(4);expect(last.stats).toEqual(all.stats);expect(last.shared).toBe(3);
  });
  it('does not silently compare different target sets when a method is missing',()=>{
    const chart=series([1,2]);const compared=chart.filter(p=>!(p.model==='XGBoost'&&p.target_ms===120000));
    expect(positionErrorView(chart,compared,methods,120000).shared).toBe(1);
    const absent=compared.filter(p=>p.model!=='XGBoost');
    const view=positionErrorView(chart,absent,methods,120000);
    expect(view.shared).toBe(0);expect(view.stats.every(s=>s.mean===null)).toBeTrue();
    expect(view.stats[2].latest?.position_error_m).toBe(6);
  });
  it('filters versions without leaking baseline targets from other versions',()=>{
    const compared=[...series([1]),...series([2]).map(p=>({...p,model_version:'v0002'}))];
    const chart=compared.map(p=>['HoldPosition','ConstantVelocity'].includes(p.model)?{...p,model_version:'baseline-v1'}:p);
    const view=positionErrorView(chart,compared,methods,120000,'v0002');
    expect(view.shared).toBe(1);expect(view.rows.length).toBe(4);
    expect(view.rows.every(p=>p.target_ms===120000)).toBeTrue();
    expect(positionErrorView(chart,compared,methods,60000,'v0002').rows).toEqual([]);
  });
  it('does not connect missing targets or separate trained versions in the chart',()=>{
    const chart=[point('LSTM',1,1),point('LSTM',2,2),point('LSTM',4,2),point('LSTM',5,2,'v0002')];
    const view=positionErrorView(chart,chart,['LSTM'],300000);
    expect(view.paths[0].path.match(/M/g)?.length).toBe(3);
    expect(view.paths[0].path.match(/L/g)?.length).toBe(1);
  });
});

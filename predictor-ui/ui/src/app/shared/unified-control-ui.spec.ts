import {Subject} from 'rxjs';
import {hiddenForScope} from './model-view-scope';
import {PositionErrorsComponent} from '../components/position-errors/position-errors.component';
import {NodeLoadComparisonComponent} from '../components/node-load-comparison/node-load-comparison.component';
import {fixture} from '../components/node-load-comparison/node-load-comparison.component.spec';
import {SimulationSetupComponent} from '../components/simulation-setup/simulation-setup.component';
import {ScenarioComponent} from '../pages/scenario/scenario.component';
import {ControlHistoryChartComponent} from '../components/node-control/control-history-chart.component';
import {decisionText,axisMinutes} from './node-control-display';
import {ControlDecision} from './NodeControl';

describe('S11 resource-reclaim explanations survive the unified UI update',()=>{
  const decision=(allocationReasons:string[])=>({
    approved:0,requested:3,before:{capacity:{reserved:2}},
    mobility:{expectedConnectionArrivals:0},
    workload:{queuedBytes:200,targetMs:180000,status:'AVAILABLE'},
    allocationReasons,estimable:true,applied:true,actual:{capacity:{ready:0}}
  } as ControlDecision);
  it('explains capacity released for another waiting node',()=>{
    expect(decisionText(decision(['IDLE_CAPACITY_RECLAIMED'])))
      .toContain('Idle capacity is being released for another node with an actual waiting queue.');
  });
  it('distinguishes a pending reclaim from an available budget',()=>{
    expect(decisionText(decision(['STARVATION_RECLAIM_PENDING'])))
      .toContain('Waiting for idle capacity at another node to be released; that budget is not available yet.');
  });
  it('explains why a waiting node cannot reclaim capacity',()=>{
    expect(decisionText(decision(['NO_RECLAIMABLE_CAPACITY'])))
      .toContain('No eligible idle capacity can currently satisfy this waiting queue within the shared budget.');
  });
  it('retains the general constraint explanation when no reclaim reason was recorded',()=>{
    expect(decisionText(decision([])))
      .toContain('The requested 3 could not all be approved within the recorded constraints.');
  });
});

describe('Unified model viewing and experiment preferences',()=>{
  it('keeps task-specific baselines and selects the shared family independently',()=>{
    expect([...hiddenForScope(['HoldPosition','ConstantVelocity','IMM/Kalman','LSTM','TCN'],'baselines')]).toEqual(['LSTM','TCN']);
    expect([...hiddenForScope(['ARIMA','LR','SeasonalNaive32','LSTM','TCN'],'baselines')]).toEqual(['LSTM','TCN']);
    expect([...hiddenForScope(['LR','LSTM','TCN'],'TCN')]).toEqual(['LR','LSTM']);
  });
  it('uses the family preset in both task panels and retains local choices on timeline changes',()=>{
    const p=new PositionErrorsComponent(),w=new NodeLoadComparisonComponent();
    p.methods=['HoldPosition','ConstantVelocity','LSTM','TCN'];p.modelScope='TCN';p.ngOnChanges();
    w.data=fixture();w.node=w.data.nodes[0];w.time=430*60000;w.modelScope='TCN';w.ngOnChanges();
    expect(p.hidden.has('LSTM')).toBeTrue();expect(p.hidden.has('TCN')).toBeFalse();
    expect(w.charts.map(t=>t.model)).toEqual(['TCN']);
    const scores=JSON.stringify(w.alignedScores);p.toggle('LSTM');w.toggle('LSTM');
    expect(JSON.stringify(w.alignedScores)).toBe(scores);
    p.time=431*60000;p.ngOnChanges();w.time=p.time;w.ngOnChanges();
    expect(p.hidden.has('LSTM')).toBeFalse();expect(w.charts.map(t=>t.model)).toEqual(['LSTM','TCN']);
    p.modelScope='all';p.ngOnChanges();w.modelScope='all';w.ngOnChanges();
    expect(p.hidden.size).toBe(0);expect(w.charts.length).toBe(3);
  });
  it('does not replace a missing family with another workload model',()=>{
    const w=new NodeLoadComparisonComponent();w.data=fixture();w.node=w.data.nodes[0];w.time=430*60000;
    w.modelScope='GRU';w.ngOnChanges();expect(w.charts).toEqual([]);
    expect(w.view.traces.length).toBe(3);
  });
  it('applies the preset to newly appearing device methods without resetting local choices',()=>{
    const p=new PositionErrorsComponent();p.methods=['HoldPosition','ConstantVelocity','LSTM','TCN'];
    p.modelScope='TCN';p.ngOnChanges();p.toggle('LSTM');
    p.methods=[...p.methods,'GRU'];p.device=1;p.ngOnChanges();
    expect(p.hidden.has('GRU')).toBeTrue();expect(p.hidden.has('LSTM')).toBeFalse();expect(p.hidden.has('TCN')).toBeFalse();
  });
  it('writes one new-run family preference into both task fields, retaining advanced overrides',()=>{
    const c=new SimulationSetupComponent();c.loadModelEnabled.TCN=true;
    c.setSharedPreference('TCN');expect(c.sharedPreference).toBe('TCN');
    expect(c.controlMobilityModel).toBe('TCN');expect(c.controlLoadModel).toBe('TCN');
    c.controlMobilityModel='ConstantVelocity';expect(c.sharedPreference).toBe('custom');
    c.setSharedPreference('auto');expect(c.controlMobilityModel).toBe('auto');expect(c.controlLoadModel).toBe('auto');
    c.loadModelEnabled.GRU=false;c.setSharedPreference('GRU');expect(c.sharedPreference).toBe('auto');
  });
});

describe('Completed simulation opens full results',()=>{
  for(const order of ['result-first','complete-first'])it(order,async()=>{
    const run$=new Subject<any>(),job$=new Subject<any>();
    const electron={hasApi:()=>true,mobilityUpdates$:run$,mobilityJobUpdates$:job$,
      dataUpdates$:new Subject(),getMobilityJob:async()=>({configure:false,state:{stage:'IDLE',active:false}})};
    const c=new ScenarioComponent({} as any,electron as any,{detectChanges:()=>{}} as any,{} as any);
    c.ngOnInit();await Promise.resolve();
    job$.next({stage:'SIMULATING',active:true});expect(c.mobilityControlsOpen).toBeTrue();
    const result={label:'new-complete-run',learning:{}};
    if(order==='result-first'){run$.next(result);expect(c.mobilityControlsOpen).toBeTrue();job$.next({stage:'COMPLETE',active:false});}
    else {job$.next({stage:'COMPLETE',active:false});run$.next(result);}
    expect(c.mobilityRun).toBe(result as any);expect(c.mobilityControlsOpen).toBeFalse();c.ngOnDestroy();
  });
});

describe('Resource history chart data semantics',()=>{
  it('keeps observations at their recorded timestamps and separates the forecast target',()=>{
    const c=new ControlHistoryChartComponent({runOutsideAngular:(f:()=>void)=>f()} as any);
    c.kind='queue';c.time=120000;c.historyMs=0;
    c.points=[{atMs:60000,queuedBytes:10},{atMs:120000,queuedBytes:20}] as any;
    c.decision={atMs:120000,workload:{queuedBytes:30,targetMs:300000}} as any;
    const chart:any={data:{datasets:[]},isDatasetVisible:()=>true,update:()=>{}};
    (c as any).chart=chart;c.canvas={nativeElement:{}} as any;c.ngOnChanges();
    expect(chart.data.datasets[0].stepped).toBe('before');
    expect(chart.data.datasets[0].data).toEqual([{x:1,y:10},{x:2,y:20}]);
    expect(chart.data.datasets[1].data).toEqual([{x:5,y:30}]);
    expect(chart.options.scales.x.max).toBe(5);
  });
  it('uses integer VM ticks and does not invent a ready state at a forecast target',()=>{
    const c=new ControlHistoryChartComponent({runOutsideAngular:(f:()=>void)=>f()} as any);
    c.kind='capacity';c.time=120000;c.historyMs=0;
    c.points=[{atMs:60000,capacity:{ready:1},approved:1,requested:2},{atMs:120000,capacity:{ready:2},approved:2,requested:2}] as any;
    c.decision={atMs:120000,workload:{queuedBytes:30,targetMs:300000}} as any;
    const chart:any={data:{datasets:[]},isDatasetVisible:()=>true,update:()=>{}};
    (c as any).chart=chart;c.canvas={nativeElement:{}} as any;c.ngOnChanges();
    expect(chart.data.datasets.every((d:any)=>d.data.length===2&&d.data.at(-1).x===2)).toBeTrue();
    expect(chart.options.scales.x.max).toBe(2);expect(chart.options.scales.y.ticks.callback(.5)).toBe('');
    expect(chart.options.scales.y.ticks.callback(2)).toBe('2');
  });
});

describe('Final capacity state stays distinct from a saved plan',()=>{
  const decision=()=>({applied:true,finished:true,samplingEnded:true,requested:1,approved:1,
    actual:{capacity:{ready:0,draining:0,notReady:0}},before:{capacity:{reserved:1}},
    mobility:{expectedConnectionArrivals:0},workload:{queuedBytes:null,status:'SAMPLING_ENDED'},
    estimable:true,allocationReasons:[]} as unknown as ControlDecision);
  it('does not present a historical target as outstanding work after confirmed completion',()=>{
    const d=decision(),before=JSON.stringify(d),text=decisionText(d);
    expect(text).toContain('Last recorded request / approved target: 1 / 1 VMs');
    expect(text).toContain('0 ready, 0 draining, 0 not ready');
    expect(text).not.toContain('still below');expect(text).not.toContain('Keep the compute');
    expect(JSON.stringify(d)).toBe(before);
  });
  it('retains the capacity gap when terminal release is not recorded',()=>{
    const d=decision();d.finished=false;
    expect(decisionText(d)).toContain('Ready capacity is still below the approved target');
    expect(decisionText(d)).not.toContain('Control recording finished');
  });
  it('does not claim completion for an unconfirmed plan',()=>{
    const d=decision();d.applied=false;
    expect(decisionText(d)).toContain('Execution is not confirmed');
    expect(decisionText(d)).not.toContain('Control recording finished');
  });
  it('keeps final nonzero ready and draining values visible without asserting a release',()=>{
    const d=decision();d.actual!.capacity.ready=1;d.actual!.capacity.draining=2;
    expect(decisionText(d)).toContain('1 ready, 2 draining, 0 not ready');
  });
  it('formats minute labels without changing fractional timestamps in chart data',()=>{
    expect(axisMinutes(.00002)).toBe('0');expect(axisMinutes(488.00002)).toBe('488');
    expect(axisMinutes(197.221234)).toBe('197.22');expect(axisMinutes(NaN)).toBe('—');
    const c=new ControlHistoryChartComponent({runOutsideAngular:(f:()=>void)=>f()} as any);
    c.kind='capacity';c.time=29280001;c.points=[{atMs:29280001,capacity:{ready:1},approved:1,requested:1}] as any;
    const chart:any={data:{datasets:[]},isDatasetVisible:()=>true,update:()=>{}};
    (c as any).chart=chart;c.canvas={nativeElement:{}} as any;c.ngOnChanges();
    expect(chart.data.datasets[0].data[0].x).toBe(29280001/60000);
    expect(chart.options.scales.x.ticks.callback(chart.data.datasets[0].data[0].x)).toBe('488');
  });
});

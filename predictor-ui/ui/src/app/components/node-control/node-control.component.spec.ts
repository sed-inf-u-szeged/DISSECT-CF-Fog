import {NodeControlComponent} from './node-control.component';
import {ElectronService} from '../../services/electron/electron.service';
import {NgZone} from '@angular/core';
import {NodeControlData,NodeControlRequest,ControlDecision} from '../../shared/NodeControl';

describe('Node control replay selection',()=>{
  let component:NodeControlComponent;
  let calls:{request:NodeControlRequest;resolve:(d:NodeControlData)=>void;reject:(e:Error)=>void}[];
  const settle=async()=>{await Promise.resolve();await Promise.resolve();};
  const data=(request:NodeControlRequest):NodeControlData=>({recordingStatus:'COMPLETE',...request,latest:null,series:[]});
  beforeEach(()=>{
    jasmine.clock().install();calls=[];
    const electron={readNodeControl:(request:NodeControlRequest)=>new Promise<NodeControlData>((resolve,reject)=>calls.push({request,resolve,reject}))};
    component=new NodeControlComponent(electron as unknown as ElectronService,{run:(f:()=>unknown)=>f()} as NgZone);
    component.runId='run-one';component.nodes=[{name:'a',latitude:0,longitude:0,radius:100},{name:'b',latitude:1,longitude:1,radius:100}];
    component.nodeId='a';component.time=1000;
  });
  afterEach(()=>{component.ngOnDestroy();jasmine.clock().uninstall();});
  it('keeps comparison filters separate from the recorded control query',async()=>{
    component.ngOnChanges();jasmine.clock().tick(120);calls[0].resolve(data(calls[0].request));await settle();
    const saved=component.data;component.displayScope='TCN';component.ngOnChanges({displayScope:{} as any});jasmine.clock().tick(120);
    expect(calls.length).toBe(1);expect(component.data).toBe(saved);
  });
  it('does not request hidden-page data and refreshes the current shared selection on return',async()=>{
    component.active=false;component.ngOnChanges();jasmine.clock().tick(120);
    expect(calls.length).toBe(0);expect(component.loading).toBeFalse();
    component.time=2000;component.nodeId='b';component.ngOnChanges();jasmine.clock().tick(120);
    expect(calls.length).toBe(0);
    component.active=true;component.ngOnChanges();jasmine.clock().tick(120);
    expect(calls.length).toBe(1);expect(calls[0].request.nodeId).toBe('b');expect(calls[0].request.cutoffMs).toBe(2000);
    calls[0].resolve(data(calls[0].request));await settle();expect(component.data?.nodeId).toBe('b');
  });
  it('cancels a queued or in-flight read when returning to predictions',async()=>{
    component.ngOnChanges();component.active=false;component.ngOnChanges();jasmine.clock().tick(120);
    expect(calls.length).toBe(0);
    component.active=true;component.ngOnChanges();jasmine.clock().tick(120);
    component.active=false;component.ngOnChanges();
    calls[0].resolve(data(calls[0].request));await settle();
    expect(component.data).toBeNull();expect(component.loading).toBeFalse();
  });
  it('coalesces slider events before loading',()=>{
    component.ngOnChanges();component.time=2000;component.ngOnChanges();jasmine.clock().tick(120);
    expect(calls.length).toBe(1);expect(calls[0].request.cutoffMs).toBe(2000);
  });
  it('keeps at most one detail read in flight and catches up to the latest cursor',async()=>{
    component.ngOnChanges();jasmine.clock().tick(20);
    component.time=1500;component.ngOnChanges();
    component.time=2000;component.ngOnChanges();jasmine.clock().tick(32);
    expect(calls.length).toBe(1);
    calls[0].resolve(data(calls[0].request));await settle();
    expect(component.data).toBeNull();
    jasmine.clock().tick(20);
    expect(calls[1].request.cutoffMs).toBe(2000);
    calls[1].resolve(data(calls[1].request));await settle();
    expect(component.data?.cutoffMs).toBe(2000);expect(component.loading).toBeFalse();
  });
  it('commits slow reads in playback order and ignores a forward reply after a reverse seek',async()=>{
    const resolveDecision=async(index:number)=>{
      const call=calls[index];
      const latest={applied:true,finished:true,atMs:call.request.cutoffMs,requested:1,approved:1} as ControlDecision;
      call.resolve({...data(call.request),latest});
      await settle();
    };
    component.ngOnChanges();jasmine.clock().tick(20);await resolveDecision(0);
    component.time=1500;component.ngOnChanges();jasmine.clock().tick(20);
    component.time=2000;component.ngOnChanges();
    expect(component.detailTime).toBe(1000);
    await resolveDecision(1);expect(component.detailTime).toBe(1500);
    expect(component.networkData).toBe(component.data);
    jasmine.clock().tick(20);
    component.time=500;component.ngOnChanges();
    await resolveDecision(2);expect(component.detailTime).toBe(1500);
    jasmine.clock().tick(20);calls[3].resolve(data(calls[3].request));await settle();
    expect(component.detailTime).toBe(500);expect(component.decision).toBeNull();
    expect(component.networkData).toBe(component.data);
  });
  it('starts reading during a continuous input burst',()=>{
    component.ngOnChanges();
    for(let i=1;i<=12;i++){
      component.time=1000+i*10;component.ngOnChanges();jasmine.clock().tick(5);
    }
    expect(calls.length).toBe(1);
    expect(calls[0].request.cutoffMs).toBeLessThan(component.time);
  });
  it('clears the previous city while another city loads',async()=>{
    component.ngOnChanges();jasmine.clock().tick(120);calls[0].resolve(data(calls[0].request));await settle();
    component.nodeId='b';component.ngOnChanges();expect(component.data).toBeNull();
    jasmine.clock().tick(120);expect(calls[1].request.nodeId).toBe('b');
  });
  it('ignores a late error from an old run',async()=>{
    component.ngOnChanges();jasmine.clock().tick(120);
    component.runId='run-two';component.ngOnChanges();jasmine.clock().tick(120);
    calls[0].reject(new Error('old failure'));await settle();expect(component.error).toBe('');expect(component.loading).toBeTrue();
    calls[1].resolve(data(calls[1].request));await settle();expect(component.data?.runId).toBe('run-two');
  });
  it('rejects a response belonging to a different replay identity',async()=>{
    component.ngOnChanges();jasmine.clock().tick(120);
    calls[0].resolve({...data(calls[0].request),nodeId:'b'});await settle();
    expect(component.data).toBeNull();expect(component.error).toContain('different replay selection');
  });
  it('emits city changes for the shared parent selection',()=>{
    let node='';component.nodeChange.subscribe(value=>node=value);component.selectNode('b');expect(node).toBe('b');
    expect(component.nodeId).toBe('a'); // The parent owns selection, not a second local selector state.
  });
  it('returns to the exact dual-forecast time even when it is already the latest saved decision',()=>{
    let target=-1;component.seekTime.subscribe(value=>target=value);
    component.data={recordingStatus:'COMPLETE',lastForecastDecisionMs:500,latest:{atMs:500} as ControlDecision};
    expect(component.canReviewForecastDecision).toBeTrue();component.reviewForecastDecision();expect(target).toBe(500);
    component.time=500;expect(component.canReviewForecastDecision).toBeFalse();
  });
  it('never navigates to a missing or future dual-forecast decision',()=>{
    let emissions=0;component.seekTime.subscribe(()=>emissions++);
    for(const at of [undefined,null,1001]){
      component.data={recordingStatus:'COMPLETE',lastForecastDecisionMs:at};
      expect(component.canReviewForecastDecision).toBeFalse();component.reviewForecastDecision();
    }
    expect(emissions).toBe(0);
  });
  it('uses the chosen history without changing replay time',()=>{
    component.historyMinutes=120;component.schedule();jasmine.clock().tick(120);
    expect(calls[0].request.historyMs).toBe(7200000);expect(calls[0].request.cutoffMs).toBe(1000);
  });
  it('does not fetch without a run identifier',()=>{
    component.runId='';component.ngOnChanges();jasmine.clock().tick(120);expect(calls.length).toBe(0);expect(component.loading).toBeFalse();
  });
  it('represents legacy results without fabricated observations',async()=>{
    component.ngOnChanges();jasmine.clock().tick(120);calls[0].resolve({recordingStatus:'NOT_RECORDED'});await settle();
    expect(component.data?.recordingStatus).toBe('NOT_RECORDED');expect(component.observation).toBeUndefined();
  });
  it('does not update a destroyed component',async()=>{
    component.ngOnChanges();jasmine.clock().tick(120);component.ngOnDestroy();
    calls[0].resolve(data(calls[0].request));await settle();expect(component.data).toBeNull();
  });
  it('can retry a failed read without changing the selection',async()=>{
    component.ngOnChanges();jasmine.clock().tick(120);calls[0].reject(new Error('damaged recording'));await settle();
    expect(component.error).toBe('damaged recording');component.schedule();jasmine.clock().tick(120);
    calls[1].resolve(data(calls[1].request));await settle();expect(component.error).toBe('');expect(component.data?.nodeId).toBe('a');
  });
  it('shows actual per-device sources and fallback preferences from the saved plan',()=>{
    const row=(model:string,version:string,preference:string|null=null,selectionReason:string|null=null)=>({forecast:{model,version,preference,selectionReason}});
    component.data={recordingStatus:'COMPLETE',latest:{mobility:{rows:[
      row('ConstantVelocity','','GRU','PREFERRED_NOT_QUALIFIED_OR_UNAVAILABLE'),
      row('ConstantVelocity','','GRU','PREFERRED_NOT_QUALIFIED_OR_UNAVAILABLE'),row('TCN','v0002')
    ]}} as ControlDecision};
    expect(component.mobilitySources).toContain('ConstantVelocity (fallback for GRU) · 2 devices');
    expect(component.mobilitySources).toContain('TCN v0002 · 1 device');
    component.data={recordingStatus:'NOT_RECORDED'};expect(component.mobilitySources).toBe('No available forecast');
  });

});

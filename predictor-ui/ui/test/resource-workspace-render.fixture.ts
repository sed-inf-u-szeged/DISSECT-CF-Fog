// Real Angular templates with an in-memory renderer; not a visual browser test.
import 'zone.js/bundles/zone-node.umd.js';
import '@angular/compiler';
import assert from 'node:assert/strict';
import {createComponent,createEnvironmentInjector,createNgModule,NgModule,RendererFactory2,NgZone,ErrorHandler,enableProdMode,ɵINJECTOR_SCOPE} from '@angular/core';
import {CommonModule} from '@angular/common';
import {FormsModule} from '@angular/forms';
import {MobilityViewComponent} from '../src/app/components/mobility-view/mobility-view.component';
import {MobilityMapComponent} from '../src/app/components/mobility-map/mobility-map.component';
import {MobilityReadinessComponent} from '../src/app/components/mobility-readiness/mobility-readiness.component';
import {PositionErrorsComponent} from '../src/app/components/position-errors/position-errors.component';
import {NodeLoadViewComponent} from '../src/app/components/node-load-view/node-load-view.component';
import {NodeLoadModelChartComponent} from '../src/app/components/node-load-comparison/node-load-model-chart.component';
import {NodeControlComponent} from '../src/app/components/node-control/node-control.component';
import {ControlHistoryChartComponent} from '../src/app/components/node-control/control-history-chart.component';
import {ButtonComponent} from '../src/app/components/buttons/button/button.component';
import {CheckboxContainerComponent} from '../src/app/components/checkbox-container/checkbox-container.component';
import {ElectronService} from '../src/app/services/electron/electron.service';
import {createRequire} from 'node:module';
import path from 'node:path';
@NgModule({declarations:[MobilityViewComponent,ButtonComponent,CheckboxContainerComponent],imports:[CommonModule,FormsModule,MobilityMapComponent,NodeLoadViewComponent,MobilityReadinessComponent,PositionErrorsComponent,NodeControlComponent]})
class ReplayTestModule {}
enableProdMode();
(NodeControlComponent as any).ctorParameters=()=>[{type:ElectronService},{type:NgZone}];
(NodeLoadModelChartComponent as any).ctorParameters=()=>[{type:NgZone}];
(ControlHistoryChartComponent as any).ctorParameters=()=>[{type:NgZone}];
const probe={observers:new Set<()=>void>(),charts:new Set<any>(),chartCalls:[] as {action:string;inAngular:boolean}[],observerCalls:0};
(globalThis as any).__liveRenderProbe=probe;
const zoneRoot=(globalThis as any).Zone.root;
let queued=false;
function childListChanged(parent:TestNode):void {
  if(!parent.connected || !probe.observers.size || queued) return;
  queued=true;
  // Native observer delivery is outside Angular; Zone invokes each callback in
  // its registration zone. Chart.js observes document childList + subtree.
  zoneRoot.run(()=>Promise.resolve().then(()=>{
    queued=false;
    for(const callback of [...probe.observers]) callback();
  }));
}
class TestNode {
  children:TestNode[]=[];parent?:TestNode;attributes:Record<string,string>={};hidden=false;disabled=false;focused=false;scrollTop=0;
  listeners:Record<string,Function>={};value='';style={};options=[];open=false;
  constructor(public name:string,public text='',public root=false) {}
  get connected():boolean {return this.root || !!this.parent?.connected;}
  scrollTo():void {this.scrollTop=0;}
  focus():void {this.focused=true;}
  scrollIntoView():void {}
  close():void {this.open=false;}
  showModal():void {this.open=true;}
}
const renderer:any={
  data:{},destroy(){},createElement:(name:string)=>new TestNode(name),createText:(text:string)=>new TestNode('#text',text),
  createComment:(text:string)=>new TestNode('#comment',text),
  appendChild(parent:TestNode,child:TestNode){if(child.parent)this.removeChild(child.parent,child);parent.children.push(child);child.parent=parent;childListChanged(parent);},
  insertBefore(parent:TestNode,child:TestNode,ref:TestNode){if(child.parent)this.removeChild(child.parent,child);const index=parent.children.indexOf(ref);if(index<0)parent.children.push(child);else parent.children.splice(index,0,child);child.parent=parent;childListChanged(parent);},
  removeChild(parent:TestNode,child:TestNode){const i=parent.children.indexOf(child);if(i>=0)parent.children.splice(i,1);child.parent=undefined;childListChanged(parent);},
  parentNode:(node:TestNode)=>node.parent,nextSibling:(node:TestNode)=>node.parent?.children[node.parent.children.indexOf(node)+1],selectRootElement:(node:TestNode)=>node,
  setAttribute(node:TestNode,key:string,value:string){node.attributes[key]=value;},removeAttribute(node:TestNode,key:string){delete node.attributes[key];},
  setProperty(node:any,key:string,value:any){node[key]=value;},setValue(node:TestNode,value:string){node.text=value;},
  addClass(node:TestNode,name:string){node.attributes['class']=[...new Set([...(node.attributes['class']??'').split(' ').filter(Boolean),name])].join(' ');},
  removeClass(node:TestNode,name:string){node.attributes['class']=(node.attributes['class']??'').split(' ').filter(c=>c!==name).join(' ');},setStyle(){},removeStyle(){},
  listen(node:TestNode,name:string,fn:Function){node.listeners[name]=fn;return()=>delete node.listeners[name];}
};
function walk(node:TestNode):TestNode[] {return [node,...node.children.flatMap(walk)];}
function text(node:TestNode):string {return node.name==='#comment'?'':node.text+node.children.map(text).join('');}
const wait=()=>new Promise(resolve=>setTimeout(resolve,0));


const require=createRequire(import.meta.url),fixture=require(path.join(process.cwd(),'test/resource-workspace-fixture.cjs'));
const zone=new NgZone({enableLongStackTrace:true}),host=new TestNode('app-mobility-view','',true);
const calls:any[]=[];
const linked = require(path.join(process.cwd(),'test/linked-resource-fixture.cjs'));
let pauseDetails=false;
const waiting: (()=>void)[]=[];
const electron={readNodeControl:async(request:any)=>{
  calls.push(request);
  if(pauseDetails && request.runId===linked.run.multi.run_id) await new Promise<void>(resolve=>waiting.push(resolve));
  return request.runId===linked.run.multi.run_id?linked.read(request):fixture.read(request);
}};
const injector=createEnvironmentInjector([{provide:ɵINJECTOR_SCOPE,useValue:'root'},{provide:RendererFactory2,useValue:{createRenderer:()=>renderer}},
 {provide:NgZone,useValue:zone},{provide:ElectronService,useValue:electron},{provide:ErrorHandler,useClass:ErrorHandler}]);
const module=createNgModule(ReplayTestModule,injector);
let ref:any;
const refresh=async(delay=0)=>{zone.run(()=>ref.changeDetectorRef.detectChanges());await new Promise(r=>setTimeout(r,delay));zone.run(()=>ref.changeDetectorRef.detectChanges());await wait();zone.run(()=>ref.changeDetectorRef.detectChanges());};
const find=(predicate:(n:TestNode)=>boolean)=>{const n=walk(host).find(predicate);assert.ok(n,'expected template element');return n!;};
const byText=(label:string)=>{const n=walk(host).find(n=>n.name==='button'&&text(n).trim()===label);assert.ok(n,'expected button '+label);return n!;};
const click=(label:string)=>zone.run(()=>byText(label).listeners['click']({}));
const change=(label:string,value:string)=>zone.run(()=>find(n=>n.attributes['aria-label']===label).listeners['change']({target:{value}}));
const panel=(name:string)=>find(n=>(n.attributes['class']??'').split(' ').includes(name));
try{
 zone.run(()=>{ref=createComponent(MobilityViewComponent,{environmentInjector:module.injector as any,hostElement:host});ref.setInput('run',fixture.run);ref.changeDetectorRef.detectChanges();});
 await refresh();
 const c=ref.instance as MobilityViewComponent;
 assert.equal(panel('prediction-page').hidden,false);assert.equal(panel('resource-page').hidden,true);
 assert.equal(calls.length,0);assert.ok(!walk(host).some(n=>n.name==='app-node-control'));
 assert.ok(walk(host).some(n=>n.name==='app-mobility-map'));assert.ok(walk(host).some(n=>n.name==='app-node-load-view'));
 assert.match(text(host),/Mobility prediction service/);
 change('Shared model family','TCN');await refresh();
 const load=find(n=>n.name==='app-node-load-comparison');
 const loadCharts=()=>walk(load).filter(n=>n.name==='app-node-load-model-chart');
 assert.equal(loadCharts().length,1);
 zone.run(()=>walk(load).find(n=>n.name==='button'&&text(n).trim()==='LSTM')!.listeners['click']({}));await refresh();
 assert.equal(loadCharts().length,2);
 const predictionPanel=panel('prediction-page');predictionPanel.scrollTop=900;
 const time=c.frame.time_ms;c.selectDevice(1);await refresh();
 click('Resource control →');await refresh(150);
 assert.equal(panel('prediction-page'),predictionPanel);assert.equal(predictionPanel.hidden,true);assert.equal(panel('resource-page').hidden,false);
 assert.equal(c.frame.time_ms,time);assert.equal(c.deviceId,1);assert.equal(loadCharts().length,2);
 assert.ok(find(n=>n.name==='h1').focused);
 const resources=panel('resource-page');
 assert.ok(walk(resources).some(n=>n.name==='svg'&&n.attributes['aria-label']==='All nodes, coverage and observed devices'));
 assert.ok(walk(resources).some(n=>n.name==='app-vm-execution'));
 assert.doesNotMatch(text(resources),/Compare nodes · observed state/);
 assert.doesNotMatch(text(predictionPanel),/Compare nodes · observed state/);
 c.showResourceSection('nodes');await refresh();assert.match(text(resources),/Compare nodes · observed state/);
 click('Close comparison');await refresh();assert.doesNotMatch(text(resources),/Compare nodes · observed state/);
 assert.ok(walk(resources).some(n=>n.attributes['id']==='resource-find'));
 const assessment=find(n=>n.attributes['aria-label']==='Assessment');
 assert.ok(walk(assessment).find(n=>n.name==='option'&&text(n).includes('Energy'))!.attributes['disabled']!==undefined);
 assert.ok(walk(assessment).find(n=>n.name==='option'&&text(n).includes('Service outcome'))!.attributes['disabled']!==undefined);
 assert.match(text(panel('decision-bar')),/Control recording finished/);assert.doesNotMatch(text(panel('decision-bar')),/still below/);
 assert.match(text(panel('overview')),/Last approved target · historical/);
 assert.equal(walk(find(n=>n.name==='app-node-control')).filter(n=>n.name==='canvas').length,1);
 click('Show capacity chart');await refresh();
 assert.equal(walk(find(n=>n.name==='app-node-control')).filter(n=>n.name==='canvas').length,2);
 // A controller event has no corresponding Mobility frame. The actual history
 // button must not round it forward to the next sample or final settlement.
 assert.ok(!c.run.frames.some(f=>f.time_ms===98001));
 const historyRange=find(n=>n.attributes['id']==='control-history');
 const whole=walk(historyRange).find(n=>n.name==='option'&&text(n)==='Whole history')!;
 zone.run(()=>historyRange.listeners['change']({target:{value:whole.value}}));await refresh(155);
 click('1.63 min');await refresh(150);
 assert.equal(c.replayTimeMs,98001);assert.equal(c.frame.time_ms,1);assert.equal(c.final,false);
 assert.equal(calls.at(-1).cutoffMs,98001);
 assert.match(text(panel('decision-bar')),/1.63 min/);
 const history=panel('history');assert.equal(history.attributes['tabindex'],'0');
 assert.ok(walk(history).some(n=>n.name==='tr'&&(n.attributes['class']??'').includes('selected')&&text(n).includes('1.63 min')));
 // The range's value is milliseconds, not a frame number.
 const slider=find(n=>n.attributes['id']==='mobility-timeline');
 assert.equal(Number(slider.value),98001);
 zone.run(()=>slider.listeners['input']({target:{value:'50001'}}));await refresh(150);
 assert.equal(c.replayTimeMs,50001);assert.equal(c.frame.time_ms,1);assert.equal(calls.at(-1).cutoffMs,50001);
 assert.match(text(panel('replay-timeline')),/Replay time\s+0.83 min/);
 click('← Back to predictions');await refresh();
 assert.equal(panel('prediction-page'),predictionPanel);assert.equal(predictionPanel.hidden,false);assert.equal(predictionPanel.scrollTop,900);
 assert.equal(c.modelScope,'TCN');assert.equal(loadCharts().length,2);assert.ok(byText('Resource control →').focused);
 assert.match(text(panel('navigation')),/Node snapshot: 0.00 min/);assert.equal(c.replayTimeMs,50001);
 const reads=calls.length;c.seekLoadTime(50001);await refresh(150);assert.equal(calls.length,reads);
 click('Resource control →');await refresh(150);
 assert.match(text(panel('decision-bar')),/Latest recorded decision/);
 assert.match(text(panel('inputs')),/actual controller input/);
 const chart=[...probe.charts].find(x=>x.data.datasets.some((d:any)=>d.label==='Ready VMs'));
 assert.equal(chart.options.scales.x.ticks.callback(.00002),'0');
 change('Shared node selection','mobility-east');await refresh(150);
 assert.equal(calls.at(-1).nodeId,'mobility-east');assert.equal(calls.at(-1).cutoffMs,c.replayTimeMs);
 click('← Back to predictions');await refresh();
 assert.equal(c.selectedNodeId,'mobility-east');assert.equal(c.loadNodeFilter,'mobility-east');assert.equal(c.replayTimeMs,50001);
 // Use the simulator's separate dual-input contract for the navigation shortcut.
 const dual={...fixture.run,multi:{...fixture.run.multi,run_id:'both-inputs'}};
 zone.run(()=>ref.setInput('run',dual));await refresh();
 change('Shared node selection','mobility-west');await refresh();
 click('Resource control →');await refresh(150);
 click('View last decision with both forecasts');await refresh(150);
 assert.equal(c.replayTimeMs,100001);assert.equal(c.frame.time_ms,1);
 assert.equal(calls.at(-1).cutoffMs,100001);
 assert.match(text(panel('inputs')),/CV v1/);assert.match(text(panel('inputs')),/ARIMA online-v1/);
 assert.ok(!walk(host).some(n=>n.name==='button'&&text(n)==='View last decision with both forecasts'));
 // A recorded terminal release must not look like a failed expansion. Keep
 // saved targets and observed counts visible, and do not claim completion early.
 const terminal={...fixture.run,multi:{...fixture.run.multi,run_id:'terminal-release'}};
 zone.run(()=>ref.setInput('run',terminal));await refresh();
 change('Shared node selection','mobility-west');await refresh();
 c.seekLoadTime(100001);await refresh();click('Resource control →');await refresh(150);
 assert.match(text(panel('decision-bar')),/Control ending · resource release/);
 assert.match(text(panel('decision-bar')),/Control completion is not yet confirmed/);
 assert.doesNotMatch(text(panel('decision-bar')),/still below|Control recording finished/);
 assert.match(text(panel('overview')),/1 draining/);
 assert.match(text(panel('overview')),/Last approved target · historical/);
 c.seekLoadTime(101001);await refresh(150);
 assert.match(text(panel('decision-bar')),/Control finished · final recorded state/);
 assert.match(text(panel('overview')),/0 draining/);
 // Select the already current device via the map, then seek through transfer,
 // disconnection, a different serving model, and a rewind. Assertions read the
 // actual chart datasets and native progress properties from the Angular view.
 zone.run(()=>ref.setInput('run',linked.run));await refresh();
 c.seekLoadTime(300*60000);await refresh();
 click('Resource control →');await refresh(155);
 const workspace=panel('resource-page');
 const hit=(predicate:(n:TestNode)=>boolean)=>{
   const target=walk(workspace).find(predicate);assert.ok(target);zone.run(()=>target!.listeners['click']({}));
 };
 const plotted=()=>[...probe.charts].find(x=>x.data.datasets.some((d:any)=>d.label.startsWith('Observed queue ·')));
 const bar=(label:string)=>walk(workspace).find(n=>n.name==='progress'&&n.attributes['aria-label']===label);
 hit(n=>n.name==='g'&&n.attributes['data-device']==='0');await refresh(155);
 assert.equal(c.resourceFocus,'device');assert.equal(c.resourceNodeId,'mobility-west');assert.equal(c.replayTimeMs,300*60000);
 assert.match(text(panel('decision-inspector')),/Following Device 0/);
 const allocation=()=>panel('network-allocation');
 const cityCard=(id:string)=>walk(allocation()).find(n=>n.attributes['data-allocation-node']===id)!;
 assert.match(text(allocation()),/32 GiB budget/);
 assert.match(text(allocation()),/Budget remaining28 GiB/);
 assert.match(text(cityCard('mobility-west')),/4 GiB1 allocated · 1 working/);
 assert.match(text(cityCard('mobility-east')),/0 GiB0 allocated · 0 working/);
 assert.match(text(panel('decision-predictions')),/CV v1 · 2 devices/);
 assert.match(text(panel('decision-predictions')),/LR online-v1/);
 assert.match(text(panel('vm-compact')),/VM 73BusyCompute task · process 5,120 input bytes/);

 const shortChart=plotted();hit(n=>n.name==='button' && text(n).trim()==='Expand chart');await refresh();assert.equal(plotted(),shortChart);
 click('Standard chart');await refresh();assert.equal(plotted(),shortChart);
 assert.equal(walk(workspace).filter(n=>n.name==='nav'&&n.attributes['aria-label']==='Choose a city or node').length,0);
 assert.equal(bar('VM 73 current task compute progress')?.value,.25);
 assert.equal(bar('LSTM Evaluating')?.value,14);
 const datasets=(name:string)=>plotted().data.datasets.find((d:any)=>d.label===name);
 assert.equal(plotted().options.scales.x.min,108);
 assert.equal(plotted().options.scales.x.max,364);
 assert.deepEqual(datasets('Earlier prediction').data.map((p:any)=>[p.x,p.y]),[[299,2300],[300,2100]]);
 assert.deepEqual(datasets('Future prediction').data.map((p:any)=>[p.x,p.y]),[[301,2000],[302,1950],[303,1900]]);
 assert.deepEqual(datasets('Control target').data,[{x:303,y:1900}]);
 assert.equal(datasets('Observed queue · workload samples').borderColor,'#e8be6d');
 assert.equal(datasets('Earlier prediction').borderColor,'#7185ef');assert.equal(datasets('Future prediction').borderColor,'#ef5b7d');
 assert.equal(datasets('Observed queue · workload samples').data.find((p:any)=>p.x===167).y,200);
 assert.equal(datasets('Observed queue · workload samples').data.at(-1).y,0);
 c.seekLoadTime(301*60000);await refresh(155);assert.equal(bar('VM 73 current task compute progress')?.value,.75);
 hit(n=>n.name==='button'&&n.attributes['aria-label']==='Show node coverage');await refresh();
 c.seekLoadTime(430*60000);await refresh(155);assert.equal(c.resourceNodeId,'');
 assert.ok(walk(workspace).some(n=>n.name==='svg'&&n.attributes['aria-label']==='All nodes, coverage and observed devices'));
 assert.ok(walk(workspace).some(n=>n.name==='polygon'&&n.attributes['class']==='coverage'));
 assert.match(text(panel('decision-inspector')),/Pin last node · mobility-west/);
 assert.equal(panel('resource-device').open,true);
 assert.match(text(panel('decision-inspector')),/Disconnected/);
 assert.equal(c.referenceNodeId,'mobility-west');assert.equal(c.resourceData,null);
 assert.equal(plotted(),shortChart);assert.match(text(panel('linked-forecast')),/Last connected city/);
 assert.equal(bar('VM 73 current task compute progress'),undefined);
 assert.ok(!walk(workspace).some(n=>text(n)==='VM task progress'));
 hit(n=>n.name==='button' && text(n).trim()==='Next recorded connection · 482.35 min');await refresh(30);
 assert.equal(c.replayTimeMs,482.35*60000);assert.equal(c.resourceFocus,'device');assert.equal(c.resourceNodeId,'mobility-east');
 assert.equal(c.referenceNodeId,'');assert.equal(plotted(),shortChart);
 c.seekLoadTime(485*60000);await refresh(155);assert.equal(c.resourceNodeId,'mobility-east');
 const curve=datasets('Future prediction');
 assert.deepEqual(curve.data.map((p:any)=>p.x),[486,487,488,489]);
 assert.ok(datasets('Earlier prediction').data.some((p:any)=>p.x===485 && p.y===3250 && p.origin===478*60000));assert.deepEqual(plotted().data.datasets.find((d:any)=>d.label==='Control target').data,[{x:488,y:3200}]);
 assert.match(text(panel('vm-compact')),/VM 334UnallocatedNo active task/);
 assert.equal(bar('VM 334 current task compute progress'),undefined);
 assert.match(text(panel('decision-predictions')),/LSTM v0001/);
 assert.match(text(panel('vm-compact')),/0 working/);
 hit(n=>n.attributes['data-allocation-node']==='mobility-west');await refresh(155);
 assert.equal(c.replayTimeMs,485*60000);assert.equal(c.resourceFocus,'node');assert.equal(c.resourceNodeId,'mobility-west');
 assert.equal(cityCard('mobility-west').attributes['aria-pressed'],'true');
 assert.equal(bar('VM 73 current task compute progress')?.value,.75);
 hit(n=>n.attributes['data-allocation-node']==='mobility-east');await refresh(155);


 const cityMarker=(name:string)=>walk(workspace).find(n=>n.name==='g' && n.attributes['aria-label']==='Inspect '+name)!;
 assert.equal(cityMarker('mobility-west').attributes['aria-pressed'],'false');
 assert.equal(cityMarker('mobility-east').attributes['aria-pressed'],'true');
 hit(n=>n.name==='g'&&n.attributes['aria-label']==='Inspect mobility-west');await refresh(155);
 const west=cityMarker('mobility-west');
 assert.equal(west.attributes['aria-pressed'],'true');
 assert.equal(cityMarker('mobility-east').attributes['aria-pressed'],'false');
 assert.equal(west.attributes['tabindex'],'0');
 const hitArea=walk(west).find(n=>n.name==='rect' && n.attributes['class']==='node-hit')!;
 assert.equal(hitArea.attributes['width'],'32');
 assert.equal(hitArea.attributes['height'],'32');
 assert.equal(hitArea.attributes['fill'],'transparent');
 const symbol=walk(west).find(n=>n.name==='rect' && n.attributes['class']==='node-symbol')!;
 assert.equal(symbol.attributes['width'],'7');
 assert.ok(walk(west).some(n=>n.name==='circle'&&n.attributes['class']==='node-key-focus'));

 assert.equal(c.resourceFocus,'node');assert.equal(calls.at(-1).nodeId,'mobility-west');
 c.seekLoadTime(430*60000);await refresh(155);assert.equal(c.resourceNodeId,'mobility-west');
 c.seekLoadTime(300*60000);await refresh(155);assert.equal(bar('VM 73 current task compute progress')?.value,.25);
 assert.match(text(panel('linked-forecast')),/LR online-v1/);
 const queueBeforeFold=plotted();
 assert.match(text(panel('capacity-tools')),/requested · .* approved · .* ready/);
 if(!walk(workspace).some(n=>n.name==='button' && text(n).trim()==='Hide capacity chart')) {click('Show capacity chart');await refresh(20);}
 hit(n=>n.name==='button' && text(n).trim()==='Hide capacity chart');await refresh(20);
 assert.equal(plotted(),queueBeforeFold);
 assert.ok(![...probe.charts].some((chart:any)=>chart.data.datasets.some((d:any)=>d.label==='Ready VMs')));
 hit(n=>n.name==='button' && text(n).trim()==='Show capacity chart');await refresh(20);
 assert.equal(plotted(),queueBeforeFold);
 // Keep the worker's next drill-down deliberately unresolved while the user
 // drags across model changes, sampling end and a reverse seek. Every input
 // must render the correct saved data on the same pair of Chart.js instances.
 const stableQueue=plotted();
 const stableCapacity=[...probe.charts].find(x=>x.data.datasets.some((d:any)=>d.label==='Ready VMs'));
 const retainedMemory=panel('city-grid');
 const retainedFlow=panel('decision-flow');
 const retainedVm=panel('vm-compact');
 const retainedDecision=c.resourceViewTime;
 const scrub=(t:number)=>{
   zone.run(()=>{slider.listeners['input']({target:{value:String(Math.round(t*60000))}});ref.changeDetectorRef.detectChanges();});
   assert.equal(panel('city-grid'),retainedMemory);
   assert.doesNotMatch(text(retainedMemory),/Awaiting snapshot/);
   assert.equal(panel('decision-flow'),retainedFlow);
   assert.equal(panel('vm-compact'),retainedVm);
   assert.equal(c.resourceViewTime,retainedDecision);
   assert.match(text(retainedVm),/VM 73/);
   assert.equal(plotted(),stableQueue);assert.equal(stableQueue.options.plugins.annotation.annotations.replay.xMin,t);
   assert.equal(stableCapacity.options.plugins.annotation.annotations.replay.xMin,t);
   assert.equal(stableCapacity.options.scales.x.max,t);
   const capacity=stableCapacity.data.datasets[0].data;
   assert.equal(capacity.at(-1).x,Math.floor(t));
   const observed=datasets('Observed queue · workload samples').data.filter((p:any)=>p.y!==null);
   assert.ok(observed.length>0 && observed.every((p:any)=>p.x<=t));
   const expectedLast=t>=485?485:Math.min(350,Math.floor(t));
   assert.equal(observed.at(-1).x,expectedLast);
   const snapshots=datasets('Observed queue · control snapshots');
   if(t>485) assert.equal(snapshots.data.at(-1).x,Math.floor(t)); else assert.equal(snapshots,undefined);
   const expected=t<478?'LR':t<=485?'LSTM':'';
   const future=datasets('Future prediction');
   const marker=datasets('Control target');
   if(expected) {
     assert.match(text(panel('linked-forecast')),new RegExp(expected));
     if(future) assert.ok(future.data.every((p:any)=>p.x>t && p.origin===(t<478?298:478)*60000));
     assert.equal(marker.data[0].x,t<478?303:488);
   } else {assert.equal(future,undefined);assert.equal(marker,undefined);}

 };
 pauseDetails=true;
 scrub(301.25);await refresh(35);assert.equal(waiting.length,1);
 for(const t of [302.5,304,478.25,480.75,485,500,481.5,301.25,303.5]) scrub(t);
 pauseDetails=false;waiting.shift()!();await refresh(55);
 assert.equal(c.resourceData?.cutoffMs,303.5*60000);
 assert.equal(calls.filter(r=>r.runId===linked.run.multi.run_id && r.includeChartWindow).length,1);
 c.followDevice(0);c.seekLoadTime(430*60000);await refresh(30);
 hit(n=>n.name==='button'&&text(n).trim()==='Pin last node · mobility-west');await refresh(35);
 assert.equal(c.resourceFocus,'node');assert.equal(c.resourceNodeId,'mobility-west');assert.equal(c.replayTimeMs,430*60000);
 c.followDevice(0);c.seekLoadTime(0);await refresh(155);assert.equal(c.resourceNodeId,'');
 assert.match(text(panel('decision-inspector')),/Awaiting first observation/);
 assert.equal(c.referenceNodeId,'');assert.equal(plotted(),undefined);
 // New results replace the resource page, and older runs have an honest empty state.
 const legacy={...fixture.run,multi:{...fixture.run.multi,run_id:'legacy'}};
 zone.run(()=>ref.setInput('run',legacy));await refresh();
 assert.equal(c.activePage,'predictions');assert.equal(c.resourceVisited,false);
 click('Resource control →');await refresh(150);
 assert.match(text(find(n=>n.name==='app-node-control')),/No resource-control recording for this run/);
 assert.ok(probe.chartCalls.every(x=>!x.inAngular),'chart lifecycle must stay outside Angular');
 console.log(JSON.stringify({status:'PASSED',scope:'Continuous slider input with delayed IPC, reverse seeks, real model changes, continuous chart instances, offline navigation, Angular map clicks, node pinning and handovers, disconnect and rewind, exact model blocks, compute and candidate progress, legacy data, terminal settlement and replay selection'}));
} finally {zone.run(()=>ref?.destroy());module.destroy();injector.destroy();}
assert.equal(probe.charts.size,0);assert.equal(probe.observers.size,0);

import {SimpleChange} from '@angular/core';
import {MobilityMapComponent} from './mobility-map.component';
import {mapScreen,mapDevices,mapProjection,inCoverage} from '../../shared/mobility-map';
import {boxesOverlap,layoutDeviceLabels} from '../../shared/mobility-map-labels';

describe('Click-to-inspect mobility detail',()=>{
  let c:MobilityMapComponent;
  const change=(...names:string[])=>Object.fromEntries(names.map(n=>[n,new SimpleChange(undefined,undefined,false)]));
  beforeEach(()=>{
    c=new MobilityMapComponent();
    c.nodes=[{name:'west',latitude:47,longitude:17,radius:1000},{name:'east',latitude:47,longitude:17.02,radius:1000},
      {name:'city_cloud',latitude:47.01,longitude:17.01,radius:500,role:'cloud'}];
    c.tracks=[{id:0,observations:[{device_id:0,time_ms:60000,latitude:47,longitude:17,previous_node:'NONE',current_node:'west'},
      {device_id:0,time_ms:120000,latitude:47,longitude:17.02,previous_node:'west',current_node:'east'}]},
      {id:1,observations:[{device_id:1,time_ms:90000,latitude:47,longitude:17,previous_node:'NONE',current_node:'east'}]}];
    c.time=60000;c.selectedNode='west';c.ngOnChanges(change('nodes','tracks','time'));
  });
  it('opens at the local device path with equal horizontal and vertical distance scales',()=>{
    expect(c.viewMode).toBe('device');expect(c.renderedDevices.map(d=>d.id)).toEqual([0]);
    expect(c.camera.width).toBe(1500);
    const origin=mapScreen({x:0,y:0},c.camera),x=mapScreen({x:100,y:0},c.camera),y=mapScreen({x:0,y:100},c.camera);
    expect(x.x-origin.x).toBeCloseTo(origin.y-y.y,8);
  });
  it('clicks nodes for coverage and devices for paths without changing replay time',()=>{
    const emitted:string[]=[];
    c.nodeChange.subscribe(name=>{emitted.push(name);c.selectedNode=name;c.ngOnChanges(change('selectedNode'));});
    c.activateNode('east');expect(c.viewMode).toBe('node');expect(emitted).toEqual(['east']);expect(c.time).toBe(60000);
    const camera={...c.camera};c.time=100000;c.ngOnChanges(change('time'));
    expect(c.viewMode).toBe('node');expect(c.camera).toEqual(camera);
    c.deviceChange.subscribe(id=>{c.selectedDevice=id;c.ngOnChanges(change('selectedDevice'));});
    c.activateDevice(1);expect(c.viewMode).toBe('device');expect(c.time).toBe(100000);expect(c.renderedDevices.map(d=>d.id)).toEqual([1]);
    expect(c.onScreen(c.currentPoint!)).toBeTrue();
    c.showNode();c.showDevice();expect(c.viewMode).toBe('device');
  });
  it('fits the selected issued forecast but never reveals a future forecast or observation',()=>{
    expect(c.devices.map(d=>d.id)).toEqual([0]);
    c.forecast={model:'LSTM',model_version:'v1',device_id:0,origin_node:'west',origin_ms:90000,target_ms:150000,predicted_latitude_deg:47,predicted_longitude_deg:17.2};
    c.ngOnChanges(change('forecast'));expect(c.predicted).toBeUndefined();
    c.time=100000;c.ngOnChanges(change('time'));expect(c.devices.length).toBe(2);expect(c.onScreen(c.predicted!)).toBeTrue();
    expect(c.devices[0].observation.time_ms).toBe(60000);
    c.time=60000;c.ngOnChanges(change('time'));expect(c.devices.length).toBe(1);expect(c.predicted).toBeUndefined();
    c.time=150000;c.ngOnChanges(change('time'));expect(c.predicted).toBeUndefined();
  });
  it('distinguishes coverage from attachment and excludes cloud circles',()=>{
    c.time=100000;c.ngOnChanges(change('time'));expect(c.inside.map(d=>d.id)).toEqual([0,1]);expect(c.connected.map(d=>d.id)).toEqual([0]);
    expect(inCoverage(c.devices[1].observation,c.nodes[0])).toBeTrue();
    expect(c.renderedNodes.find(n=>n.node.name==='city_cloud')!.outline).toBe('');
    c.selectedNode='city_cloud';c.showNode();expect(c.connected.length).toBe(0);expect(c.inside.length).toBe(0);
  });
  it('keeps local framing usable when the clock advances, reverses or reaches an unobserved device',()=>{
    c.time=120000;c.ngOnChanges(change('time'));expect(c.onScreen(c.currentPoint!)).toBeTrue();
    expect(c.renderedDevices[0].observation.time_ms).toBe(120000);
    c.time=60000;c.ngOnChanges(change('time'));expect(c.renderedDevices[0].observation.time_ms).toBe(60000);
    c.selectedDevice=1;c.ngOnChanges(change('selectedDevice'));expect(c.device).toBeUndefined();expect(c.renderedDevices).toEqual([]);
    c.time=100000;c.ngOnChanges(change('time'));expect(c.onScreen(c.currentPoint!)).toBeTrue();
  });
  it('does not fit retrospective future truth or include it in current node counts',()=>{
    const camera={...c.camera};
    c.forecast={model:'HoldPosition',model_version:'',device_id:0,origin_node:'west',origin_ms:60000,target_ms:120000,predicted_latitude_deg:47,predicted_longitude_deg:17};
    c.truth={...c.tracks[0].observations[1],longitude:120};c.ngOnChanges(change('truth','forecast'));
    expect(c.retrospective).toBeDefined();expect(c.camera).toEqual(camera);expect(c.connected.length).toBe(1);expect(c.truthOutside).toBeTrue();
    c.fitTruth();expect(c.truthOutside).toBeFalse();expect(c.connected.length).toBe(1);expect(c.devices[0].observation.time_ms).toBe(60000);
    c.truth={...c.truth,device_id:99};c.ngOnChanges(change('truth'));expect(c.retrospective).toBeUndefined();
  });
  it('separates labels for overlapping points without moving positions and offers an unambiguous picker',()=>{
    c.time=100000;c.ngOnChanges(change('time'));c.showNode();
    const points=JSON.stringify(c.renderedDevices.map(d=>d.point));
    expect(c.deviceLabels.map(l=>l.text)).toEqual(['D0','D1']);
    expect(boxesOverlap(c.deviceLabels[0],c.deviceLabels[1])).toBeFalse();
    const selected:number[]=[];c.deviceChange.subscribe(id=>{selected.push(id);c.selectedDevice=id;c.ngOnChanges(change('selectedDevice'));});
    c.inspectMarker(0);expect(selected).toEqual([]);expect(c.pickerDevices.map(d=>d.id)).toEqual([0,1]);
    expect(JSON.stringify(c.renderedDevices.map(d=>d.point))).toBe(points);
    c.inspectLabel(c.deviceLabels[1]);expect(selected).toEqual([1]);expect(c.viewMode).toBe('device');expect(c.pickerDevices).toEqual([]);
  });
  it('groups a hundred coincident devices and allows every device to be selected by ID',()=>{
    const o=c.tracks[0].observations[0];
    c.tracks=Array.from({length:100},(_,id)=>({id,observations:[{...o,device_id:id}]}));
    c.ngOnChanges(change('tracks'));c.showNode();
    expect(c.renderedDevices.length).toBe(100);expect(c.deviceLabels.length).toBe(1);expect(c.deviceLabels[0].text).toBe('100 devices');
    c.inspectLabel(c.deviceLabels[0]);expect(c.pickerDevices.map(d=>d.id)).toEqual(Array.from({length:100},(_,i)=>i));
    const labels=JSON.stringify(c.deviceLabels);c.tracks=[...c.tracks].reverse();c.ngOnChanges(change('tracks'));
    expect(JSON.stringify(c.deviceLabels)).toBe(labels);expect(c.pickerDevices.length).toBe(100);
  });
  it('lays out edge labels without overlapping each other or the node name',()=>{
    const points=[{id:0,point:{x:1,y:1}},{id:1,point:{x:999,y:539}},{id:2,point:{x:500,y:270}},{id:3,point:{x:502,y:270}}];
    const reserved=[{x:465,y:282,width:70,height:22}];
    const first=layoutDeviceLabels(points,reserved);
    expect(first.labels.length).toBe(4);expect(layoutDeviceLabels([...points].reverse(),reserved)).toEqual(first);
    first.labels.forEach((label,i)=>{
      expect(label.x).toBeGreaterThanOrEqual(12);expect(label.x+label.width).toBeLessThanOrEqual(988);
      expect(label.y).toBeGreaterThanOrEqual(40);expect(label.y+label.height).toBeLessThanOrEqual(480);
      expect(boxesOverlap(label,reserved[0])).toBeFalse();
      expect(first.labels.slice(i+1).every(other=>!boxesOverlap(label,other))).toBeTrue();
    });
  });
  it('suppresses the unrelated selected-device forecast while inspecting a node',()=>{
    c.forecast={model:'HoldPosition',model_version:'',device_id:0,origin_node:'west',origin_ms:60000,target_ms:120000,predicted_latitude_deg:47,predicted_longitude_deg:17};
    c.ngOnChanges(change('forecast'));expect(c.predicted).toBeDefined();
    c.showNode();expect(c.predicted).toBeUndefined();
    c.showDevice();expect(c.predicted).toBeDefined();
  });
  it('retains recent known trails through final draining without interpolating missing minutes',()=>{
    const o=c.tracks[0].observations[0],tracks=[{id:0,observations:[{...o,time_ms:0},{...o,time_ms:60000},{...o,time_ms:1200000}]}];
    const project=mapProjection(c.nodes);
    expect(mapDevices(tracks,1190000,10,project)[0].observation.time_ms).toBe(60000);
    const final=mapDevices(tracks,5000000,10,project)[0];expect(final.trail.length).toBe(1);expect(final.observation.time_ms).toBe(1200000);
  });
  it('fits all ten nodes and all observed devices, including devices outside coverage',()=>{
    c.nodes=Array.from({length:10},(_,i)=>({name:'city'+i,latitude:46+i*.18,longitude:16+i*.35,radius:i===9?0:30000,role:(i===9?'cloud':'fog') as 'cloud'|'fog'}));
    c.tracks=Array.from({length:100},(_,id)=>({id,observations:[{device_id:id,time_ms:60000,latitude:46+id*.022,longitude:16+id*.04,previous_node:'NONE',current_node:'NONE'}]}));
    c.defaultView='global';c.ngOnChanges({nodes:new SimpleChange(null,c.nodes,true),tracks:new SimpleChange(null,c.tracks,true),selectedDevice:new SimpleChange(null,0,true)});
    expect(c.viewMode).toBe('global');expect(c.renderedNodes.length).toBe(10);expect(c.visibleDevices).toBe(100);
    expect(c.renderedNodes.every(n=>c.onScreen(n.point))).toBeTrue();expect(c.disconnectedCount).toBe(100);
    expect(c.renderedNodes[9].outline).toBe('');
  });
  it('keeps manual zoom and pan while replay advances and resets on fit',()=>{
    c.showGlobal();const initial={...c.camera};c.zoom(.5);c.pan(70,30);const moved={...c.camera};
    c.time=100000;c.ngOnChanges(change('time'));expect(c.camera).toEqual(moved);
    c.resetView();expect(c.camera.width).toBeGreaterThan(moved.width);expect(c.camera.x).toBeCloseTo(initial.x,3);
  });
  it('uses only past observations for arrows, and hides stationary, missing and stale motion',()=>{
    c.time=119999;c.ngOnChanges(change('time'));expect(c.devices[0].direction).toBeNull();
    c.time=120000;c.ngOnChanges(change('time'));expect(c.devices[0].direction!.x).toBeGreaterThan(.99);expect(c.devices[0].speed).toBeGreaterThan(0);
    c.time=250001;c.ngOnChanges(change('time'));expect(c.devices[0].direction).toBeNull();expect(c.devices[0].speed).toBeNull();
    c.tracks[0]={...c.tracks[0],observations:[c.tracks[0].observations[0],{...c.tracks[0].observations[1],longitude:17}]};c.time=120000;c.ngOnChanges(change('tracks','time'));
    expect(c.devices[0].direction).toBeNull();expect(c.devices[0].speed).toBe(0);
  });
  it('never applies another replay time or city control evidence to map counts',()=>{
    c.controlData={runId:'one',nodeId:'east',cutoffMs:c.time,recordingStatus:'COMPLETE',latest:{atMs:c.time} as any};
    expect(c.selectedControl).toBeNull();c.controlData.nodeId='west';expect(c.selectedControl).toBeTruthy();
    c.time++;expect(c.selectedControl).toBeNull();
  });
  it('filters a large connected list by ID without moving devices or changing counts',()=>{
    const o=c.tracks[0].observations[0];c.tracks=Array.from({length:100},(_,id)=>({id,observations:[{...o,device_id:id}]}));c.ngOnChanges(change('tracks'));
    c.connectedSearch='Device 99';expect(c.filteredConnected.map(d=>d.id)).toEqual([99]);expect(c.connected.length).toBe(100);expect(c.time).toBe(60000);
  });

});

describe('Shared observed path controls',()=>{
  const minute = 60000;
  function observations(id: number, times: number[]) {
    return times.map(t=>({device_id:id,time_ms:t*minute,latitude:47+t/10000,longitude:19+id/10+t/100,
      previous_node:'NONE',current_node:'NONE'}));
  }
  function map(times = [0,1,2,3,4,5]) {
    const c=new MobilityMapComponent();
    c.nodes=[{name:'West',latitude:47,longitude:19,radius:30000}];
    c.tracks=[0,3,7].map(id=>({id,observations:observations(id,times)}));
    c.time=3*minute;c.defaultView='global';c.selectedNode='West';
    c.ngOnChanges({nodes:new SimpleChange(null,c.nodes,true),tracks:new SimpleChange(null,c.tracks,true)});
    c.setHistory(0);
    return c;
  }
  function seek(c:MobilityMapComponent,t:number) {
    c.time=t*minute;c.ngOnChanges({time:new SimpleChange(undefined,c.time,false)});
  }
  function drawing(c:MobilityMapComponent,id=0) {
    return c.paths.find(p=>p.id===id)?.pieces.map(p=>p.d).join('') || '';
  }
  it('can compare multiple IDs independently of the inspected device and node',()=>{
    const c=map(),focus:number[]=[];c.deviceChange.subscribe(id=>focus.push(id));
    c.setTrailMode('custom');c.toggleTrail(7);expect(c.displayedTrailIds).toEqual([0,7]);
    expect(c.paths.map(p=>p.id).sort()).toEqual([0,7]);expect(focus).toEqual([]);
    c.activateNode('West');c.activateDevice(3);expect(c.viewMode).toBe('global');
    expect(focus).toEqual([3]);expect(c.time).toBe(3*minute);expect(c.displayedTrailIds).toEqual([0,7]);
    c.setTrailMode('all');expect(c.paths.length).toBe(3);c.setTrailMode('off');expect(c.paths).toEqual([]);
    c.setTrailMode('custom');expect(c.displayedTrailIds).toEqual([0,7]);
    c.clearTrails();expect(c.paths).toEqual([]);expect(c.selectedNode).toBe('West');
  });
  it('reveals only observed samples and never bridges missing intervals on seeking backward',()=>{
    const c=map([0,1,2,6,7,8]);c.setTrailMode('all');
    seek(c,1.9);const before=drawing(c);expect(before.match(/L/g)?.length).toBe(1);
    seek(c,8);expect(drawing(c).match(/M/g)?.length).toBe(2);expect(drawing(c).match(/L/g)?.length).toBe(4);
    seek(c,1.9);expect(drawing(c)).toEqual(before);seek(c,-1);expect(c.paths).toEqual([]);
  });
  it('fits observed paths even with end markers offscreen, preserving manual framing until the next fit',()=>{
    const c=map();c.setTrailMode('all');c.pan(10000,3000);
    expect(c.visibleDevices).toBe(0);expect(c.paths.length).toBe(3);
    c.fitPaths();expect(c.visibleDevices).toBe(3);const bounds={...c.camera};
    seek(c,2);expect(c.camera).toEqual(bounds);
    expect(c.focusedLabel?.text).toBe('D0');c.linkedWorkspace=true;c.focusDevice=false;seek(c,2.1);
    expect(c.focusedLabel).toBeUndefined();c.focusDevice=true;seek(c,2.2);expect(c.focusedLabel?.ids).toEqual([0]);
  });
  it('reuses completed segments and clips a partial segment at either end of a history window',()=>{
    const times=Array.from({length:145},(_,i)=>i);
    const c=map(times);c.setTrailMode('all');seek(c,131.5);
    const first=c.paths[0].pieces[0];seek(c,134);
    expect(c.paths[0].pieces[0]).toBe(first);
    expect(drawing(c).match(/L/g)?.length).toBe(134);
    c.setHistory(30);expect(drawing(c).match(/L/g)?.length).toBe(30);
    seek(c,64);expect(drawing(c).match(/L/g)?.length).toBe(30);
    seek(c,999);expect(drawing(c).match(/L/g)?.length).toBe(30);
  });
});

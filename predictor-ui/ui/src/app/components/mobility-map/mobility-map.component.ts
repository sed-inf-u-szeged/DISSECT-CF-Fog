import {NodeControlData} from '../../shared/NodeControl';
import {taskBytesLabel} from '../../shared/task-bytes';
import {CommonModule} from '@angular/common';
import {AfterViewInit, ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, EventEmitter, Inject, Input, NgZone, OnChanges, OnDestroy, Optional, Output, SimpleChanges, ViewChild} from '@angular/core';
import {FormsModule} from '@angular/forms';
import {DeviceMapLabel, layoutDeviceLabels} from '../../shared/mobility-map-labels';
import {MobilityLoad, MobilityNode, MobilityObservation, PositionPrediction} from '../../shared/MobilityRun';
import {ObservedTrail, TrailMode, TrailPiece, TrailSelection} from '../../shared/mobility-map-trails';
import {DEFAULT_VIEWPORT, MapViewport, coveragePoints,fitMap,hasCoverage,inCoverage,MapCamera,MapDevice,mapDevices,MapPoint,mapProjection,mapScreen,MapTrack,orderedMapNodes,NODE_COLOR,zoomMap,panMap} from '../../shared/mobility-map';

@Component({selector:'app-mobility-map',standalone:true,imports:[CommonModule,FormsModule],
  templateUrl:'./mobility-map.component.html',styleUrls:['./mobility-map.component.scss','./mobility-map-canvas.scss','./mobility-map-picker.scss','./mobility-map-overview.scss','./mobility-map-trails.scss'],changeDetection:ChangeDetectionStrategy.OnPush})
export class MobilityMapComponent implements OnChanges, AfterViewInit, OnDestroy {
  taskBytesLabel=taskBytesLabel;
  @Input() defaultView:'device'|'node'|'global'='device';
  @Input() controlData:NodeControlData|null=null;
  @Input() controlTime?: number;
  @Input() showDirection=true;
  @Input() linkedWorkspace = false;
  @Input() focusDevice = false;
  @Input() nodes:MobilityNode[]=[];
  @Input() tracks:MapTrack[]=[];
  @Input() time=0;
  @Input() selectedDevice=0;
  @Input() selectedNode='';
  @Input() loads:Pick<MobilityLoad,'node'|'waiting_assignment_bytes'|'running_tasks'|'completed_tasks'|'running_task_bytes'|'completed_task_bytes'>[]=[];
  @Input() loadTime?:number;
  @Input() forecast?:PositionPrediction;
  @Input() truth?:MobilityObservation;
  @Input() truthRequested=false;
  @Input() showPaths=true;
  @Input() showForecast=true;
  @Input() pathMinutes=10;
  @Input() sampleIntervalMs = 60000;
  @Input() trailSelection: TrailSelection = {mode:'off', ids:[]};
  @Output() trailSelectionChange = new EventEmitter<TrailSelection>();
  @Output() deviceChange=new EventEmitter<number>();
  @Output() nodeChange=new EventEmitter<string>();
  @Output() viewLoad=new EventEmitter<void>();
  @Output() pathMinutesChange=new EventEmitter<number>();
  viewMode:'device'|'node'|'global'='device';
  connectedSearch='';
  private manualCamera=false;
  private drag?:{id:number;x:number;y:number};
  camera:MapCamera={x:0,y:0,width:2000};
  devices:MapDevice[]=[];
  orderedNodes:MobilityNode[]=[];
  renderedNodes:{node:MobilityNode;point:MapPoint;outline:string}[]=[];
  renderedDevices:{id:number;point:MapPoint;observation:MobilityObservation;direction:MapPoint|null}[]=[];
  viewport: MapViewport = DEFAULT_VIEWPORT;
  @ViewChild('mapCanvas') private canvas?: ElementRef<SVGSVGElement>;
  private resizeObserver?: ResizeObserver;
  private trailCache = new WeakMap<MapTrack['observations'], ObservedTrail>();
  paths: {id:number; pieces:TrailPiece[]}[] = [];
  pathBounds: MapPoint[] = [];
  trackIds: number[] = [];
  trailSearch = '';
  focusedLabel?: DeviceMapLabel;

  constructor(@Optional() @Inject(ChangeDetectorRef) private changes?: ChangeDetectorRef,
              @Optional() @Inject(NgZone) private zone?: NgZone) {}

  ngAfterViewInit(): void {
    const svg = this.canvas?.nativeElement;
    if (typeof ResizeObserver === 'undefined' || !svg?.getBoundingClientRect) return;
    this.resizeObserver = new ResizeObserver(entries => {
      const {width,height} = entries[0].contentRect;
      const viewport = {width:Math.round(width), height:Math.round(height)};
      if (viewport.width < 1 || viewport.height < 1 ||
          (viewport.width === this.viewport.width && viewport.height === this.viewport.height)) return;
      this.zone?.run(() => {
        this.viewport = viewport;
        this.updateView();
        this.changes?.markForCheck();
      });
    });
    this.resizeObserver.observe(svg);
  }

  ngOnDestroy(): void { this.resizeObserver?.disconnect(); }
  predicted?:MapPoint;
  retrospective?:MapPoint;
  deviceLabels:DeviceMapLabel[]=[];
  otherLabels: DeviceMapLabel[] = [];
  nearbyGroups:number[][]=[];
  pickerIds:number[]=[];
  private includeTruthInView=false;
  private project=mapProjection([]);
  private geometry:{node:MobilityNode;point:MapPoint;ring:MapPoint[]}[]=[];
  readonly hasCoverage=hasCoverage;
  readonly nodeColor=NODE_COLOR;

  ngOnChanges(changes:SimpleChanges):void {
    if (changes['tracks']) this.trackIds = this.tracks.map(track=>track.id).sort((a,b)=>a-b);
    if (changes['nodes'] || changes['sampleIntervalMs']) this.trailCache = new WeakMap();
    if(changes['time']||changes['selectedDevice']||changes['forecast']||changes['truth']) this.includeTruthInView=false;
    if(changes['nodes']) {
      this.project=mapProjection(this.nodes);this.orderedNodes=orderedMapNodes(this.nodes);
      this.geometry=this.orderedNodes.map(node=>({node,point:this.project(node.latitude,node.longitude),ring:coveragePoints(node,this.project)}));
      this.viewMode=this.defaultView;this.manualCamera=false;
    }
    if(changes['nodes']||changes['tracks']||changes['time']) {
      this.devices=mapDevices(this.tracks,this.time,0,this.project,false);
    }
    // A deliberate device choice takes priority when its connected node changes too.
    if(!this.linkedWorkspace && !this.comparing && changes['selectedDevice']&&!changes['selectedDevice'].firstChange){this.viewMode='device';this.manualCamera=false;}
    if(this.linkedWorkspace && changes['focusDevice'] && !this.focusDevice && this.viewMode==='device') {
      this.viewMode='global';
      this.manualCamera=false;
    }
    if (changes['selectedNode']) {
      this.connectedSearch = '';
      if (this.viewMode === 'node') {
        this.manualCamera = false;
        if (this.linkedWorkspace && !this.node) this.viewMode = 'global';
      }
    }
    this.updateView();
  }
  get device(){return this.devices.find(d=>d.id===this.selectedDevice);}
  get node(){return this.nodes.find(n=>n.name===this.selectedNode);}
  get load(){return this.loads.find(n=>n.node===this.selectedNode);}
  get connected(){return this.devices.filter(d=>d.observation.current_node===this.selectedNode);}
  get filteredConnected(){const q=this.connectedSearch.trim().toLowerCase();return this.connected.filter(d=>('device '+d.id).includes(q));}
  get selectedControl(){return this.controlData?.cutoffMs===(this.controlTime ?? this.time)&&this.controlData.nodeId===this.selectedNode?this.controlData.latest:null;}
  highlightDevice(id: number): boolean {
    return id === this.selectedDevice && (!this.linkedWorkspace || this.focusDevice);
  }
  get disconnectedCount(){return this.devices.filter(d=>d.observation.current_node==='NONE').length;}
  nodePrediction(name:string){return this.controlData?.cutoffMs===(this.controlTime ?? this.time)?this.controlData.overview?.find(n=>n.nodeId===name)?.mobility:undefined;}
  directionPath(d:{direction:MapPoint|null}):string {const v=d.direction;if(!v)return '';const x=v.x*25,y=v.y*25;return `M${v.x*7},${v.y*7}L${x},${y}M${x-v.x*7-v.y*4},${y-v.y*7+v.x*4}L${x},${y}L${x-v.x*7+v.y*4},${y-v.y*7-v.x*4}`;}
  get inside(){const n=this.node;return n?this.devices.filter(d=>inCoverage(d.observation,n)):[];}
  get visibleDevices(){return this.renderedDevices.filter(d=>this.onScreen(d.point)).length;}
  get pickerDevices(){return this.renderedDevices.filter(d=>this.pickerIds.includes(d.id)).sort((a,b)=>a.id-b.id);}
  get currentPoint(){return this.device?mapScreen(this.device.point,this.camera,this.viewport):undefined;}
  get visibleForecast(){return this.forecast && this.forecast.device_id===this.selectedDevice && this.forecast.origin_ms<=this.time && this.forecast.target_ms>this.time ? this.forecast:undefined;}
  get coincident(){const p=this.visibleForecast,o=this.device?.observation;return !!p&&!!o&&Math.abs(p.predicted_latitude_deg-o.latitude)<1e-9&&Math.abs(p.predicted_longitude_deg-o.longitude)<1e-9;}
  get truthOutside(){return !!this.retrospective&&!this.onScreen(this.retrospective);}
  get matchingTruth(){const p=this.visibleForecast,t=this.truth;return p&&t&&t.device_id===this.selectedDevice&&t.time_ms===p.target_ms&&Number.isFinite(t.latitude)&&Number.isFinite(t.longitude)?t:undefined;}
  get scaleBar(){
    const raw=this.camera.width*.14,unit=10**Math.floor(Math.log10(raw)),n=raw/unit;
    const metres=(n>=5?5:n>=2?2:1)*unit;
    return {pixels:metres/this.camera.width*this.viewport.width,label:metres>=1000?(metres/1000)+' km':metres+' m'};
  }
  minutes(t:number){return (t/60000).toFixed(2);}
  city(name:string){return name.replace(/_(fog[12]|cloud)$/,'');}
  role(n:MobilityNode){return n.role==='cloud'||n.name.endsWith('_cloud')?'Cloud':'Fog';}
  knownNode(name:string){return this.nodes.some(n=>n.name===name);}
  connectionName(name:string){return name==='NONE'?'Disconnected':name==='UNKNOWN'?'Not recorded':this.city(name);}
  connectionCount(name:string){return this.devices.filter(d=>d.observation.current_node===name).length;}
  trackDevice(_index:number,d:{id:number}){return d.id;}
  trackNode(_index:number,n:{node:MobilityNode}){return n.node.name;}
  onScreen(p:MapPoint){return p.x>=0&&p.x<=this.viewport.width&&p.y>=0&&p.y<=this.viewport.height;}

  get comparing(): boolean {
    return this.viewMode==='global' && (this.trailSelection.mode==='custom' || this.trailSelection.mode==='all');
  }
  get matchingIds(): number[] {
    const query=this.trailSearch.trim().toLowerCase();
    return this.trackIds.filter(id=>!query || ('device '+id).includes(query) || ('d'+id).includes(query));
  }
  get displayedTrailIds(): readonly number[] {
    if (this.trailSelection.mode==='all') return this.trackIds;
    if (this.trailSelection.mode==='custom') return this.trailSelection.ids;
    return this.trailSelection.mode==='current' ? [this.selectedDevice] : [];
  }
  private setTrailSelection(selection: TrailSelection): void {
    this.trailSelection=selection;
    this.trailSelectionChange.emit(selection);
    this.updateView();
  }
  setTrailMode(mode: TrailMode): void {
    let ids=this.trailSelection.ids;
    if (mode==='custom' && !ids.length && this.trackIds.includes(this.selectedDevice)) ids=[this.selectedDevice];
    this.setTrailSelection({mode,ids});
  }
  toggleTrail(id: number): void {
    const ids = this.trailSelection.ids.includes(id) ? this.trailSelection.ids.filter(item=>item!==id)
      : [...this.trailSelection.ids,id].sort((a,b)=>a-b);
    this.setTrailSelection({mode:'custom',ids});
  }
  setHistory(minutes: number): void {
    this.pathMinutes=minutes;
    this.pathMinutesChange.emit(minutes);
    this.updateView();
  }
  clearTrails(): void { this.setTrailSelection({mode:'custom',ids:[]}); }
  trackId(_index:number,id:number):number {return id;}
  trackPiece(_index:number,piece:TrailPiece):number {return piece.start;}

  private updatePaths(): void {
    const single=this.viewMode==='device';
    const ids=new Set(single ? (this.showPaths ? [this.selectedDevice] : [])
      : this.viewMode==='global' ? this.displayedTrailIds : []);
    this.paths=[];
    this.pathBounds=[];
    for (const track of this.tracks) {
      if (!ids.has(track.id)) continue;
      let cache=this.trailCache.get(track.observations);
      if (!cache) {
        const interval=Number.isFinite(this.sampleIntervalMs) && this.sampleIntervalMs>0 ? this.sampleIntervalMs : 60000;
        cache=new ObservedTrail(track.observations,this.project,interval);
        this.trailCache.set(track.observations,cache);
      }
      const pieces=cache.at(this.time,this.pathMinutes);
      if (!pieces.length) continue;
      this.paths.push({id:track.id,pieces});
      for (const piece of pieces) this.pathBounds.push(...piece.bounds);
    }
    // Draw the inspected device last when several paths coincide.
    this.paths.sort((a,b)=>Number(this.highlightDevice(a.id))-Number(this.highlightDevice(b.id)));
  }

  get trailTransform(): string {
    const scale=this.viewport.width/this.camera.width;
    const origin=mapScreen({x:0,y:0},this.camera,this.viewport);
    return 'matrix('+[scale,0,0,-scale,origin.x,origin.y].join(' ')+')';
  }
  get gridPath(): string {
    const {width,height}=this.viewport;
    return [0.25,0.5,0.75].map(f=>'M0,'+height*f+'H'+width+'M'+width*f+',0V'+height).join('');
  }
  fitPaths(): void {
    if (!this.pathBounds.length) return;
    this.camera=fitMap(this.pathBounds,200,this.viewport);
    this.manualCamera=true;
    this.updateView();
  }

  private updateView():void {
    this.updatePaths();
    if (!this.manualCamera) {
      const node=this.geometry.find(n=>n.node.name===this.selectedNode);
      if (this.viewMode==='global') {
        this.camera=fitMap([...this.geometry.flatMap(n=>[n.point,...n.ring]),...this.devices.map(d=>d.point)],200,this.viewport);
      } else if (this.viewMode==='device' && this.device) {
        const p=this.showForecast ? this.visibleForecast : undefined;
        this.camera=fitMap([this.device.point,...this.pathBounds,
          ...(p?[this.project(p.predicted_latitude_deg,p.predicted_longitude_deg)]:[]),
          ...(this.includeTruthInView&&this.matchingTruth?[this.project(this.matchingTruth.latitude,this.matchingTruth.longitude)]:[])],1500,this.viewport);
      } else if (node) {
        this.camera=fitMap([node.point,...node.ring],3000,this.viewport);
      } else {
        this.camera=fitMap(this.geometry.flatMap(n=>[n.point,...n.ring]),200,this.viewport);
      }
    }
    const point=(p:MapPoint)=>mapScreen(p,this.camera,this.viewport);
    const path=(points:MapPoint[])=>points.map(p=>{const v=point(p);return v.x.toFixed(2)+','+v.y.toFixed(2);}).join(' ');
    this.renderedNodes=this.geometry.map(n=>({node:n.node,point:point(n.point),outline:path(n.ring)}));
    const shown=this.viewMode==='device'?this.devices.filter(d=>d.id===this.selectedDevice):this.devices.filter(d=>this.onScreen(point(d.point)));
    this.renderedDevices=shown.map(d=>({id:d.id,point:point(d.point),observation:d.observation,direction:d.direction}));
    const reserved=this.renderedNodes.filter(n=>this.onScreen(n.point)).flatMap(n=>[
      {x:n.point.x-9,y:n.point.y-9,width:18,height:18},
      {x:n.point.x-(this.city(n.node.name).length*8+16)/2,y:n.point.y+12,width:this.city(n.node.name).length*8+16,height:22}
    ]);
    const focusId=this.highlightDevice(this.selectedDevice) ? this.selectedDevice : undefined;
    const labels=layoutDeviceLabels(this.renderedDevices.filter(d=>this.onScreen(d.point)),reserved,
      {viewport:this.viewport,focusId,showAll:this.viewMode==='node'});
    this.focusedLabel=labels.focused;
    this.deviceLabels=this.viewMode==='node'?labels.labels:[];
    this.otherLabels=this.deviceLabels.filter(label=>label.key!==this.focusedLabel?.key);
    this.nearbyGroups=labels.groups;
    this.pickerIds=this.viewMode!=='device'?this.pickerIds.filter(id=>shown.some(d=>d.id===id)):[];
    const p=this.viewMode==='device'?this.visibleForecast:undefined;
    this.predicted=p?point(this.project(p.predicted_latitude_deg,p.predicted_longitude_deg)):undefined;
    // Only explicit "Fit target" changes framing; truth never changes counts.
    const truth=this.matchingTruth;
    this.retrospective=p&&truth?point(this.project(truth.latitude,truth.longitude)):undefined;
  }
  fitTruth():void {this.manualCamera=false;this.includeTruthInView=true;this.updateView();}
  inspectMarker(id:number):void {
    const group=this.nearbyGroups.find(g=>g.includes(id))??[id];
    if(this.viewMode!=='device'&&group.length>1)this.pickerIds=[...group];
    else this.activateDevice(id);
  }
  inspectLabel(label:DeviceMapLabel):void {
    if(label.ids.length===1)this.activateDevice(label.ids[0]);
    else this.pickerIds=[...label.ids];
  }
  chooseVisibleDevice():void {this.pickerIds=this.renderedDevices.map(d=>d.id);}
  showDevice():void {
    this.viewMode = 'device';
    this.manualCamera = false;
    this.activateDevice(this.selectedDevice);
  }
  showGlobal():void {this.viewMode='global';this.pickerIds=[];this.resetView();}
  resetView():void {
    this.manualCamera=false;
    this.updateView();
    if (this.viewMode==='global' && (this.geometry.length || this.devices.length)) this.manualCamera=true;
  }
  zoom(factor:number,anchor={x:this.viewport.width/2,y:this.viewport.height/2}):void {
    this.manualCamera=true;
    this.camera=zoomMap(this.camera,anchor,factor,this.viewport);
    this.updateView();
  }
  pan(dx:number,dy:number):void {
    this.manualCamera=true;
    this.camera=panMap(this.camera,dx,dy,this.viewport);
    this.updateView();
  }
  wheelZoom(event:WheelEvent):void {
    if (!event.ctrlKey || !event.deltaY) return;
    const svg=event.currentTarget as SVGSVGElement, matrix=svg.getScreenCTM();
    if (!matrix) return;
    event.preventDefault();
    const cursor=new DOMPoint(event.clientX,event.clientY).matrixTransform(matrix.inverse());
    this.zoom(event.deltaY>0 ? 1.15 : 1/1.15,cursor);
  }
  keyPan(event:KeyboardEvent):void {
    if (event.target!==event.currentTarget) return;
    const offsets:Record<string,[number,number]>={ArrowLeft:[80,0],ArrowRight:[-80,0],ArrowUp:[0,80],ArrowDown:[0,-80]};
    const offset=offsets[event.key];
    if (offset) { event.preventDefault(); this.pan(...offset); }
  }
  startPan(event:PointerEvent):void {
    if(event.button!==0||(event.target as Element).closest('.device,.node,.device-label'))return;
    this.drag={id:event.pointerId,x:event.clientX,y:event.clientY};(event.currentTarget as Element).setPointerCapture(event.pointerId);
  }
  movePan(event:PointerEvent):void {if(!this.drag||this.drag.id!==event.pointerId)return;
    const rect=(event.currentTarget as Element).getBoundingClientRect();const scale=Math.min(rect.width/this.viewport.width,rect.height/this.viewport.height);if(scale<=0)return;
    this.pan((event.clientX-this.drag.x)/scale,(event.clientY-this.drag.y)/scale);this.drag={id:event.pointerId,x:event.clientX,y:event.clientY};
  }
  endPan():void {this.drag=undefined;}
  showNode():void {this.manualCamera=false;this.viewMode='node';this.updateView();}
  activateDevice(id:number):void {
    this.pickerIds = [];
    if (!this.linkedWorkspace && !this.comparing) {
      this.manualCamera = false;
      this.viewMode = 'device';
    }
    this.deviceChange.emit(id);
    this.updateView();
  }
  activateNode(name:string):void {
    this.pickerIds = [];
    if ((!this.linkedWorkspace && !this.comparing) || this.viewMode === 'device') {
      this.manualCamera = false;
      this.viewMode = this.linkedWorkspace ? 'global' : 'node';
    }
    this.nodeChange.emit(name);
    this.updateView();
  }
}

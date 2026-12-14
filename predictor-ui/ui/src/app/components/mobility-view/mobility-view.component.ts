import {TrailSelection} from '../../shared/mobility-map-trails';
import {NodeControlData} from '../../shared/NodeControl';
import {byteText,timeText} from '../../shared/node-control-display';
import {TRAINABLE_FAMILIES,mobilityViewMethod} from '../../shared/model-view-scope';
import {nodeCounter} from '../../shared/mobility-result-stream';
import {taskBytesLabel} from '../../shared/task-bytes';
import {POSITION_COLORS} from '../../shared/position-errors';
import { Component, ElementRef, Input, OnChanges, OnDestroy, ViewChild } from '@angular/core';
import { MobilityRun, MobilityLoad, MobilityNode, MobilityMethod, PositionPrediction, MobilityFrame, MobilityLearningRun, PositionEvaluation } from '../../shared/MobilityRun';
import { MapTrack, mapDevices, mapProjection, MapDevice, orderedMapNodes, lastKnownIndex, NODE_COLOR } from '../../shared/mobility-map';
import { lifecycleAt, positionMetrics, recentMovement, stateLabel } from '../../shared/mobility-display';

type LoadMetric = 'running_tasks' | 'waiting_assignment_bytes' | 'running_task_bytes' | 'completed_task_bytes';

@Component({
  selector: 'app-mobility-view',
  templateUrl: './mobility-view.component.html',
  styleUrls: ['./mobility-view.component.scss', './mobility-view-layout.scss', './mobility-view-axes.scss','./mobility-global-controls.scss','./mobility-resource-page.scss']
})
export class MobilityViewComponent implements OnChanges, OnDestroy {
  taskBytesLabel=taskBytesLabel;
  readonly resourceBytes=byteText;readonly resourceMinutes=timeText;
  controlData:NodeControlData|null=null;
  resourceFocus: 'node' | 'device' = 'node';
  compareOpen = false;
  historyOpen = false;
  mapTrailSelection: TrailSelection = {mode:'off', ids:[]};
  get mapIntervalMs(): number {
    const interval = Number(this.sourceRun?.props?.['interval_ms']);
    return Number.isFinite(interval) && interval>0 ? interval : 60000;
  }
  predictionArrows = false;
  resourceArrows = true;
  deviceSearch = '';
  deviceSearchError = '';
  samplingEndMs: number | null = null;

  get resourceViewTime(): number {
    const frame = this.controlData;
    return this.activePage === 'resources' && frame?.runId === this.controlRunId && frame?.cutoffMs != null
      ? frame.cutoffMs : this.replayTimeMs;
  }

  private connectionAt(time: number): string {
    const connection = this.run.observations[lastKnownIndex(this.run.observations, time)]?.current_node;
    return connection && this.mapNodes.some(node => node.name === connection) ? connection : '';
  }
  get resourceNodeId(): string {
    return this.resourceFocus === 'node' ? this.selectedNodeId : this.connectionAt(this.resourceViewTime);
  }
  get mapResourceNode(): string {
    return this.resourceFocus === 'node' ? this.selectedNodeId : this.connectionAt(this.replayTimeMs);
  }
  get resourceQueryNode(): string {
    return this.mapResourceNode || (this.resourceFocus === 'device' ? this.visitsAt(this.replayTimeMs).previous?.current_node : '') || '';
  }

  private attachedTrack?: {run: MobilityRun; samples: MobilityRun['observations']};
  get recordedConnections() { return this.visitsAt(this.resourceViewTime); }
  private visitsAt(time: number) {
    if (this.attachedTrack?.run !== this.run) {
      const known = new Set(this.mapNodes.map(n => n.name));
      this.attachedTrack = {run:this.run, samples:this.run.observations.filter(o => known.has(o.current_node))};
    }
    const samples = this.attachedTrack.samples;
    const index = lastKnownIndex(samples, time);
    return {previous:samples[index], next:samples[index + 1]};
  }

  // A disconnected device has no current resource owner. Its last observed
  // city can still supply an explicitly labelled chart for this replay time.
  get referenceNodeId(): string {
    return this.resourceFocus === 'device' && !this.resourceNodeId
      ? this.recordedConnections.previous?.current_node ?? '' : '';
  }

  followDevice(id: number): void {
    if (!this.mapTracks.some(track => track.id === id)) return;
    this.resourceFocus = 'device';
    this.deviceSearchError = '';
    this.selectDevice(id);
    this.deviceSearch = 'Device ' + id;
  }

  findResource(value: string): void {
    this.deviceSearch = value;
    this.deviceSearchError = '';
    const query = value.trim().toLowerCase();
    if (!query) return;
    const city = this.mapNodes.find(node => [node.name, this.cityName(node.name)]
      .some(name => name.toLowerCase() === query));
    if (city) {
      this.selectNode(city.name);
      return;
    }
    const match = /^(?:device\s*)?(\d+)$/i.exec(query);
    if (match && this.mapTracks.some(track => track.id === Number(match[1]))) {
      this.followDevice(Number(match[1]));
      return;
    }
    this.deviceSearchError = 'Choose a recorded city or device ID.';
  }

  compareNode(name: string): void {
    this.selectNode(name);
    this.compareOpen = false;
    this.historyOpen = false;
  }

  private connectionsCache?: {tracks: MapTrack[]; node: string; time: number; ids: number[]};
  get connectedIds(): number[] {
    const node = this.resourceNodeId, time = this.resourceViewTime;
    const cache = this.connectionsCache;
    if (cache && cache.tracks === this.mapTracks && cache.node === node && cache.time === time) return cache.ids;
    const ids = this.mapTracks.filter(track =>
      track.observations[lastKnownIndex(track.observations, time)]?.current_node === node).map(track => track.id);
    this.connectionsCache = {tracks: this.mapTracks, node, time, ids};
    return ids;
  }
  get samplingBoundaryPercent(): number {
    return this.samplingEndMs === null || this.replayEndMs <= 0 ? 100 :
      Math.min(100, 100 * this.samplingEndMs / this.replayEndMs);
  }
  get resourceData() {
    const d = this.controlData;
    return this.activePage === 'resources' && d?.runId === this.controlRunId &&
      d?.nodeId === this.resourceNodeId && d?.cutoffMs === this.resourceViewTime ? d : null;
  }
  receiveControlData(data:NodeControlData|null):void {this.controlData=data;}
  get deviceControl(){return this.resourceData?.latest?.mobility.rows.find(r=>r.deviceId===String(this.deviceId));}
  get resourceForecast():PositionPrediction|undefined {const f=this.deviceControl?.forecast,p=f?.predictedPosition;
    if(!f||!p||f.status!=='AVAILABLE'||f.originMs==null||f.targetMs==null||f.targetMs<=this.resourceViewTime)return undefined;
    return {device_id:this.deviceId,model:f.model as MobilityMethod,model_version:f.version??'',origin_ms:f.originMs,target_ms:f.targetMs,
      origin_node:this.observation.current_node,predicted_latitude_deg:p.latitude,predicted_longitude_deg:p.longitude};}
  get deviceDataSample(){const rows=this.run.deviceData??[];return rows[lastKnownIndex(rows,this.resourceViewTime)];}
  private motionCache?:{run:MobilityRun;time:number;value:MapDevice|undefined};
  get deviceMotion(){if(this.motionCache?.run===this.run&&this.motionCache.time===this.resourceViewTime)return this.motionCache.value;
    const value=mapDevices([{id:this.deviceId,observations:this.run.observations}],this.resourceViewTime,10,mapProjection(this.mapNodes))[0];
    this.motionCache={run:this.run,time:this.resourceViewTime,value};return value;}
  get deviceDirection():string {const d=this.deviceMotion;if(d?.speed==null)return 'Not available';if(!d.direction)return 'Stationary';
    const degrees=(Math.atan2(d.direction.x,-d.direction.y)*180/Math.PI+360)%360;
    return ['N','NE','E','SE','S','SW','W','NW'][Math.round(degrees/45)%8]+' · '+degrees.toFixed(0)+'°';}

  modelScope='all';
  get modelFamilies(){return TRAINABLE_FAMILIES.filter(m=>this.methods.includes(m as any)||this.nodeLoad?.models.includes(m));}
  setModelScope(value:string):void {this.modelScope=value;this.model=mobilityViewMethod(value);}

  private sourceRun!: MobilityRun;
  private activeRun!: MobilityRun;
  deviceId = 0;
  selectedNodeId = '';
  mapTracks:MapTrack[]=[];
  get mapNodes(){return this.sourceRun.nodes;}
  @Input() set run(value: MobilityRun) {
    this.mapTrailSelection={mode:'off', ids:[]};
    this.sourceRun = value;this.controlData=null;this.motionCache=undefined;
    this.modelScope = 'all';
    this.resourceFocus = 'node';
    this.compareOpen = false;
    this.historyOpen = false;
    this.deviceSearch = '';
    this.deviceSearchError = '';
    const lastSamples = value.nodeLoad?.nodes?.map(n => n.samples?.at(-1)?.time_ms)
      .filter((at): at is number => at !== undefined && Number.isFinite(at)) ?? [];
    this.samplingEndMs = lastSamples.length ? Math.max(...lastSamples) : null;
    this.deviceId = value.devices?.[0]?.id ?? value.observations[0]?.device_id ?? 0;
    this.activeRun = value.devices?.[0]?.data ?? value;
    this.mapTracks=value.devices?.length ? value.devices.map(d=>({id:d.id,observations:d.data.observations})) : [{id:this.deviceId,observations:value.observations}];
    this.loadFrames = undefined;
    this.errorCache = undefined;
  }
  get run(): MobilityRun { return this.activeRun; }
  private positionDataCache?:{run:MobilityRun;chart:PositionEvaluation[];comparison:PositionEvaluation[]};
  get positionData() {
    if(this.positionDataCache?.run===this.run)return this.positionDataCache;
    const comparison=[...(this.run.learning?.evaluations??[]),...(this.run.comparison?.evaluations??[])];
    const chart=this.run.baselines?[...this.run.baselines.evaluations,...comparison.filter(p=>!['HoldPosition','ConstantVelocity'].includes(p.model))]:comparison;
    return this.positionDataCache={run:this.run,chart,comparison};
  }
  get predictionWorkers() { return this.sourceRun?.multi?.worker_processes; }
  get devices() { return this.sourceRun?.devices ?? []; }
  get nodeLoad() { return this.sourceRun?.nodeLoad; }
  private exactReplayTime: number | null = null;
  private readonly emptyFrame: MobilityFrame = {time_ms:0,sample_kind:'OBSERVATION',nodes:[]};
  get replayTimeMs(): number { return this.exactReplayTime ?? this.run.frames[this.index]?.time_ms ?? 0; }
  get replayEndMs(): number { return this.sourceRun.frames.at(-1)?.time_ms ?? 0; }
  private get displayedIndex(): number {
    return this.resourceViewTime === this.replayTimeMs ? this.index : lastKnownIndex(this.run.frames, this.resourceViewTime);
  }
  get nodeSnapshotTime(): number | undefined { return this.run.frames[this.displayedIndex]?.time_ms; }
  get nodeSnapshotLabel(): string { return this.nodeSnapshotTime===undefined ? 'No snapshot yet' : this.minutes(this.nodeSnapshotTime)+' min'; }
  get previousSampleIndex(): number { const at=this.run.frames[this.index]?.time_ms; return at!==undefined && at<this.replayTimeMs ? this.index : this.index-1; }
  seekLoadTime(time: number): void {
    if(!Number.isSafeInteger(time) || time<0)return;
    this.pause();
    this.setReplayTime(time);
  }
  private setReplayTime(time: number): void {
    this.exactReplayTime=Math.min(time,this.replayEndMs);
    // Samples are evidence, not the clock. Never snap forward across a control event.
    this.index=lastKnownIndex(this.run.frames,this.exactReplayTime);
  }
  selectDevice(id: number): void {
    const device = this.devices.find(d => d.id === id);
    if (!device) return;
    if (id === this.deviceId) return;
    this.pause();
    const time=this.replayTimeMs;
    this.deviceId = id;
    this.activeRun = device.data;
    this.seekLoadTime(time);
    this.errorVersion = '';
    this.model = this.modelScope==='all' && !this.run.learning ? 'velocity' : mobilityViewMethod(this.modelScope);
    // The global node filter stays independent of the selected device trajectory.
    if (this.versionDetails) this.versionDetails.nativeElement.open = false;
  }
  get capacityControlled():boolean { return this.sourceRun?.multi?.capacity_control === true; }
  get controlRunId():string { return this.sourceRun?.multi?.run_id || this.sourceRun?.learning?.run_id || this.sourceRun?.label || ''; }
  activePage:'predictions'|'resources'='predictions';
  resourceVisited=false;
  private previousPredictionTime = 0;
  get predictionTime(): number { return this.activePage === 'resources' ? this.previousPredictionTime : this.replayTimeMs; }
  private focusTimer?:ReturnType<typeof setTimeout>;
  @ViewChild('resourceEntry') resourceEntry?:ElementRef<HTMLButtonElement>;
  @ViewChild('resourceHeading') resourceHeading?:ElementRef<HTMLElement>;
  showNodeControl():void {
    this.pause();this.previousPredictionTime=this.replayTimeMs;this.resourceVisited=true;this.activePage='resources';
    this.focusPage('resources');
  }
  showPredictions():void {
    this.pause();
    const connectedNode = this.resourceNodeId;
    if (connectedNode) {
      this.selectedNodeId = connectedNode;
      this.loadNodeFilter = connectedNode;
    }
    this.activePage='predictions';this.focusPage('predictions');
  }
  private focusPage(page:'predictions'|'resources'):void {
    clearTimeout(this.focusTimer);
    // Focus after Angular has revealed the destination; preserve each page's scroll.
    this.focusTimer=setTimeout(()=>{
      if(this.activePage===page)(page==='resources'?this.resourceHeading:this.resourceEntry)?.nativeElement.focus({preventScroll:true});
    },0);
  }
  @ViewChild('resourceMap', {read:ElementRef}) resourceMap?:ElementRef<HTMLElement>;
  @ViewChild('controlPanel', {read:ElementRef}) controlPanel?:ElementRef<HTMLElement>;
  showResourceSection(section: 'map' | 'control' | 'nodes'): void {
    if (section === 'nodes') {
      this.compareOpen = true;
      setTimeout(() => this.observedNodes?.nativeElement.scrollIntoView({block: 'nearest'}), 0);
      return;
    }
    const target = section === 'map' ? this.resourceMap?.nativeElement :
      this.controlPanel?.nativeElement.querySelector?.('[data-forecast-section]');
    target?.scrollIntoView({behavior: 'smooth', block: 'start'});
  }
  @ViewChild('content') content?: ElementRef<HTMLElement>;
  @ViewChild('mobilitySection') mobilitySection?: ElementRef<HTMLElement>;
  @ViewChild('positionErrors') positionErrors?: ElementRef<HTMLElement>;
  @ViewChild('observedNodes') observedNodes?: ElementRef<HTMLElement>;
  @ViewChild('nodeLoadSection', {read:ElementRef}) nodeLoadSection?: ElementRef<HTMLElement>;
  @ViewChild('versionDetails') versionDetails?: ElementRef<HTMLDetailsElement>;
  showNodeLoad(): void { this.nodeLoadSection?.nativeElement.scrollIntoView({behavior:'smooth',block:'start'}); }
  showSection(section:'mobility'|'errors'|'nodes'):void {
    if(section==='nodes'&&this.activePage!=='resources'){this.showNodeControl();setTimeout(()=>this.showResourceSection('nodes'),0);return;}
    const target=section==='mobility'?this.mobilitySection:section==='errors'?this.positionErrors:this.observedNodes;
    target?.nativeElement.scrollIntoView({behavior:'smooth',block:'start'});
  }
  index = 0;
  model: string = 'velocity';
  errorVersion = '';
  errorWindowMinutes = 0;
  get methods(): MobilityMethod[] { return ['HoldPosition', 'ConstantVelocity', 'LSTM', ...(this.run.comparison?.methods ?? [])]; }
  readonly methodColors = POSITION_COLORS;
  readonly stateLabel = stateLabel;
  showActual = true;
  showFuture = true;
  showTruth = false;
  pathWindowMinutes = 10;
  timer?: ReturnType<typeof setInterval>;
  readonly replaySpeeds = [0.5, 1, 5, 15, 30, 60, 120, 300, 600];
  replaySpeed = 60;
  private clockOrigin = 0;
  private simulationOrigin = 0;
  loadMetric: LoadMetric = 'waiting_assignment_bytes';
  loadWindowMinutes = 0;
  loadNodeFilter = '';
  hiddenMethods = new Set<MobilityMethod>();
  get orderedNodes() { return orderedMapNodes(this.sourceRun.nodes); }
  nodeColor(_name: string): string { return NODE_COLOR; }
  cityName(name: string): string { return name.replace(/_(fog[12]|cloud)$/, ''); }
  nodeRole(node: MobilityNode): string { return node.role === 'cloud' || node.name.endsWith('_cloud') ? 'Cloud' : 'Fog'; }
  selectNode(name:string):void {
    if(!this.sourceRun.nodes.some(n=>n.name===name))return;
    if (this.activePage === 'resources') {
      this.resourceFocus = 'node';
      this.deviceSearch = '';
      this.deviceSearchError = '';
    }
    this.selectedNodeId=name;
    this.loadNodeFilter=name;
  }
  get visibleLoadNodes() { const selected = this.activePage==='resources' && this.resourceFocus==='device' ? this.resourceNodeId : this.loadNodeFilter; return this.orderedNodes.filter(n=>!this.loadNodeFilter || n.name===selected); }
  selectObservedNode(name: string): void {
    if (name) this.selectNode(name);
    else this.loadNodeFilter = '';
  }
  currentLoad(name: string) { return this.frame.nodes.find(n=>n.node===name); }
  get visibleMethods() { return this.methods.filter(m=>!this.hiddenMethods.has(m)); }
  toggleErrorMethod(method: MobilityMethod): void {
    if (this.hiddenMethods.has(method)) this.hiddenMethods.delete(method);
    else if (this.visibleMethods.length > 1) this.hiddenMethods.add(method);
  }
  readonly ticks = [0, 1, 2, 3];
  readonly metrics: { label: string; key: keyof MobilityLoad }[] = [
    { label: 'Device uploads (bytes)', key: 'device_upload_completed_bytes_derived' },
    { label: 'Offload sent (bytes)', key: 'offload_sent_bytes' },
    { label: 'Offload received (bytes)', key: 'offload_received_bytes' },
    { label: 'Queued data (bytes)', key: 'waiting_assignment_bytes' },
    { label: 'Running tasks', key: 'running_tasks' },
    { label: 'Completed tasks', key: 'completed_tasks' },
    { label: 'Running task input (bytes)', key: 'running_task_bytes' },
    { label: 'Completed task input (bytes, total)', key: 'completed_task_bytes' }
  ];
  // Completed run data is immutable. Keep only the currently rendered paths;
  // the shared node-load cache survives a device switch at the same frame.
  private loadFrames?: MobilityFrame[];
  private loadMaxima: Record<LoadMetric, number> = { running_tasks: 3, waiting_assignment_bytes: 300,running_task_bytes:300,completed_task_bytes:300 };
  private loadPathIndex = -1;
  private loadReplayTime = -1;
  private loadWindow = -1;
  private visibleLoadFrames: MobilityFrame[] = [];
  private loadPaths = new Map<string, string>();
  private errorCache?: {
    run: MobilityRun; learning?: MobilityLearningRun; frames: MobilityFrame[]; time: number; version: string; visible: string; window: number;
    start: number; end: number; hasHistory: boolean;
    rows: PositionEvaluation[]; comparisonRows: PositionEvaluation[]; maximum: number; paths: Map<MobilityMethod, string>;
    metrics: ({model: MobilityMethod} & ReturnType<typeof positionMetrics>)[];
  };

  ngOnChanges(): void {
    this.pause();clearTimeout(this.focusTimer);
    this.activePage='predictions';this.resourceVisited=false;
    this.model = this.modelScope==='all' && !this.run.learning ? 'velocity' : mobilityViewMethod(this.modelScope);
    this.errorVersion = '';
    this.errorWindowMinutes = 0;
    this.showTruth = false;
    this.pathWindowMinutes = 10;
    this.hiddenMethods.clear();
    this.loadWindowMinutes = this.run.nodes.length > 2 ? 30 : 0;
    this.loadNodeFilter = '';
    // Open the completed history in one view. Charts and event history allow rewinding.
    this.exactReplayTime=null;
    this.index = Math.max(0,this.run.frames.length-1);
    this.selectedNodeId=this.sourceRun.nodes.some(n=>n.name===this.observation.current_node) ? this.observation.current_node : this.orderedNodes[0]?.name ?? '';
    this.loadNodeFilter = this.selectedNodeId;
    this.content?.nativeElement.scrollTo({top: 0});
    if (this.versionDetails) this.versionDetails.nativeElement.open = false;
  }
  ngOnDestroy(): void { this.pause();clearTimeout(this.focusTimer); }
  get frame() { return this.run.frames[this.displayedIndex] ?? this.emptyFrame; }
  get hasObservation() { return lastKnownIndex(this.run.observations,this.resourceViewTime)>=0; }
  get observation() { return this.run.observations[lastKnownIndex(this.run.observations,this.resourceViewTime)]
    ?? {device_id:this.deviceId, time_ms:this.resourceViewTime, latitude:+(this.run.props['device_start_latitude_deg']??this.run.props['start_latitude_deg']),
      longitude:+(this.run.props['device_start_longitude_deg']??this.run.props['start_longitude_deg']), previous_node:'NONE', current_node:'NONE'}; }
  get forecast() { return this.final ? undefined : this.run.predictions.find(p => p.origin_ms <= this.replayTimeMs && p.target_ms > this.replayTimeMs); }
  get evaluation() { return this.run.evaluations.find(e => e.origin_ms === this.forecast?.origin_ms); }
  get matured() { return this.run.evaluations.filter(e => e.target_ms <= this.replayTimeMs).slice(-1)[0]; }
  get final() { return this.frame.sample_kind === 'FINAL'; }
  get shownForecast(): PositionPrediction | undefined {
    if (this.final) return undefined;
    if(TRAINABLE_FAMILIES.includes(this.model as any) && !this.run.comparison?.methods.includes(this.model as any)) return undefined;
    const learning = this.run.learning;
    if (this.run.comparison?.methods.some(m => m === this.model)) return this.run.comparison.predictions.find(p => p.origin_ms <= this.replayTimeMs && p.target_ms > this.replayTimeMs && p.model === this.model);
    const early = this.run.baselines?.predictions.find(p=>p.origin_ms<=this.replayTimeMs && p.target_ms>this.replayTimeMs
      && p.model===(this.model==='selected'?'HoldPosition':this.method));
    if (this.model==='hold' || this.model==='velocity') { if(early) return early; }
    if (learning) return this.model === 'selected'
      ? learning.selectedPredictions.find(p => p.origin_ms <= this.replayTimeMs && p.target_ms > this.replayTimeMs)
        ?? (this.replayTimeMs < (learning.selectedPredictions[0]?.origin_ms ?? Infinity) ? early : undefined)
      : learning.predictions.find(p => p.origin_ms <= this.replayTimeMs && p.target_ms > this.replayTimeMs && p.model === this.method);
    const p = this.forecast;
    return p ? { model: this.method, model_version: '', device_id: this.observation.device_id,
      origin_ms: p.origin_ms, target_ms: p.target_ms, origin_node: p.origin_node,
      predicted_latitude_deg: this.model === 'hold' ? p.hold_latitude : p.velocity_latitude,
      predicted_longitude_deg: this.model === 'hold' ? p.hold_longitude : p.velocity_longitude } : undefined;
  }
  get method(): MobilityMethod { return this.model === 'hold' ? 'HoldPosition' : this.model === 'lstm' ? 'LSTM' : this.run.comparison?.methods.find(m => m === this.model) ?? 'ConstantVelocity'; }
  get targetObservation() { return this.run.observations.find(o => o.time_ms === this.shownForecast?.target_ms); }
  get originCoverage() { return this.run.nodes.find(n => n.name === this.shownForecast?.origin_node); }
  get lifecycle() { return this.run.learning ? lifecycleAt(this.run.learning, this.replayTimeMs) : undefined; }
  get strategyText() {
    const p = this.run.props;
    return p['mobility_strategy'] === 'random_city'
      ? `Random cities · ${p['movement_style']} · ${p['speed_min_m_s']}–${p['speed_max_m_s']} m/s`
      : p['mobility_strategy'] === 'random_walk'
      ? `RandomWalk · ${p['speed_min_m_s']}–${p['speed_max_m_s']} m/s · radius ${p['radius_m']} m`
      : `Nomadic · ${p['speed_m_s']} m/s · repeat ${p['route_repeats'] ?? 'not recorded'}`;
  }
  get latestPositionEvaluation() {
    const data = this.run.learning;
    if (this.run.comparison?.methods.some(m => m === this.model)) return this.run.comparison.evaluations.filter(e => e.model === this.model && e.target_ms <= this.replayTimeMs).at(-1);
    const recorded=(this.model === 'selected' ? data?.selectedEvaluations : data?.evaluations.filter(e => e.model === this.method))
      ?.filter(e => e.target_ms <= this.replayTimeMs).at(-1);
    const baseline=this.run.baselines?.evaluations.filter(e=>e.target_ms<=this.replayTimeMs
      && e.model===(this.model==='selected'?'HoldPosition':this.method)).at(-1);
    return this.model==='hold'||this.model==='velocity' ? baseline??recorded : recorded??baseline;
  }
  private get errorChart() {
    const {learning, frames} = this.run, time = this.replayTimeMs, version = this.errorVersion, visible=this.visibleMethods.join(','), window=this.errorWindowMinutes;
    if (this.errorCache && this.errorCache.run === this.run && this.errorCache.learning === learning && this.errorCache.frames === frames
      && this.errorCache.time === time && this.errorCache.version === version && this.errorCache.visible === visible && this.errorCache.window === window) return this.errorCache;
    const comparisonRows = [...(learning?.evaluations ?? []), ...(this.run.comparison?.evaluations ?? [])].filter(e => e.target_ms <= time
      && (!version || e.model_version === version));
    const targets=new Set(comparisonRows.map(e=>e.origin_ms+'|'+e.target_ms));
    const history=(this.run.baselines ? [...this.run.baselines.evaluations.filter(e=>e.target_ms<=time
      && (!version || targets.has(e.origin_ms+'|'+e.target_ms))),
      ...comparisonRows.filter(e=>!['HoldPosition','ConstantVelocity'].includes(e.model))] : comparisonRows).sort((a,b)=>a.target_ms-b.target_ms);
    const start=window ? Math.max(frames[0].time_ms,time-window*60000)
      : Math.min(history[0]?.target_ms??time,time);
    const rows=window ? history.filter(e=>e.target_ms>=start) : history;
    let largest = 0;
    for (const row of rows) if (!this.hiddenMethods.has(row.model)) largest = Math.max(largest, row.position_error_m);
    const unit = largest ? 10 ** Math.floor(Math.log10(largest)) : 1;
    this.errorCache = {run:this.run, learning, frames, time, version, visible, window, start,
      end:Math.max(start+60000,time),hasHistory:history.length>0,rows,comparisonRows,
      maximum: largest ? Math.ceil(largest / unit) * unit : 1,
      paths: new Map<MobilityMethod, string>(),
      metrics: this.methods.map(model => ({model, ...positionMetrics(comparisonRows.filter(r => r.model === model))}))};
    return this.errorCache;
  }
  get errorRows() { return this.errorChart.rows; }
  get hasErrorHistory() { return this.errorChart.hasHistory; }
  get comparisonMetrics() { return this.errorChart.metrics; }
  comparisonTime(model: MobilityMethod): number | null {
    const rows = this.errorChart.comparisonRows.filter(r => r.model === model && r.predict_wall_ms !== undefined);
    return rows.length ? rows.reduce((s,r) => s + r.predict_wall_ms!, 0) / rows.length : null;
  }
  get selectedMetrics() { return positionMetrics(this.run.learning?.selectedEvaluations.filter(e => e.target_ms <= this.replayTimeMs) ?? []); }
  get errorMaximum() { return this.errorChart.maximum; }
  get errorTicks(): number[] {
    const maximum = this.errorMaximum, raw = maximum / 4;
    const unit = 10 ** Math.floor(Math.log10(raw));
    const step = ([1, 2, 2.5, 5, 10].find(n => n * unit >= raw) ?? 10) * unit;
    const values = Array.from({length: Math.floor(maximum / step) + 1}, (_, i) => i * step);
    if (maximum - values[values.length - 1] > step * .01) values.push(maximum);
    return values;
  }
  errorTick(value: number) { return value.toLocaleString('en-US', {maximumFractionDigits: 6}); }
  errorTime(i: number) {
    const {start,end}=this.errorChart;
    return start+(end-start)*i/3;
  }
  errorX(time: number) { return 60+800*(time-this.errorTime(0))/(this.errorTime(3)-this.errorTime(0)); }
  errorY(value: number) { return 180 - value / this.errorMaximum * 150; }
  errorPath(model: MobilityMethod) {
    const chart = this.errorChart;
    const cached = chart.paths.get(model);
    if (cached !== undefined) return cached;
    const rows = chart.rows.filter(e => e.model === model);
    const path = rows.map((row, i) => `${i && rows[i - 1].model_version === row.model_version ? 'L' : 'M'}${this.errorX(row.target_ms)},${this.errorY(row.position_error_m)}`).join(' ');
    chart.paths.set(model, path);
    return path;
  }
  get errorEndpoints() { return this.visibleMethods.flatMap(model=>{
    const row=this.errorRows.filter(e=>e.model===model).at(-1);
    return row ? [{model,x:(this.errorX(row.target_ms)-60)/8,y:row.position_error_m/this.errorMaximum*100,
      title:`${model}: ${row.position_error_m.toFixed(2)} m at ${(row.target_ms/60000).toFixed(2)} min`}] : [];
  }); }
  jumpToVersion(time: number): void { this.seekLoadTime(time); }
  get pathObservations() {return recentMovement(this.run.observations,this.replayTimeMs,this.pathWindowMinutes);}
  get predictionAtObservation():boolean {
    const p=this.shownForecast,o=this.observation;
    return !!p && Math.abs(p.predicted_latitude_deg-o.latitude)<1e-9 && Math.abs(p.predicted_longitude_deg-o.longitude)<1e-9;
  }
  get distance() {
    const p = this.shownForecast, node = this.originCoverage; if (!p || !node) return 0;
    const a = p.predicted_latitude_deg * Math.PI / 180;
    const b = p.predicted_longitude_deg * Math.PI / 180;
    const c = node.latitude * Math.PI / 180, d = node.longitude * Math.PI / 180;
    return 12756274 * Math.asin(Math.min(1, Math.sqrt(Math.sin((a - c) / 2) ** 2 + Math.cos(a) * Math.cos(c) * Math.sin((b - d) / 2) ** 2)));
  }
  get exitWarning() { return !!this.shownForecast && !!this.originCoverage && this.distance > this.originCoverage.radius; }
  get connectionEvents() { return this.run.observations.filter(o => o.time_ms <= this.resourceViewTime && o.current_node !== o.previous_node).slice(-3).reverse(); }
  get transferEvents() { return this.run.transfers.filter(t => t.time_ms <= this.resourceViewTime && t.event_sequence <= (this.frame.nodes[0]?.offload_event_sequence ?? 0)).slice(-3).reverse(); }
  get finalCompleted() { return this.run.frames.slice(-1)[0].nodes.reduce((n, row) => n + row.completed_tasks, 0); }
  get finalCompletedBytes():number|undefined {
    const rows=this.run.frames.slice(-1)[0].nodes;
    return rows.every(r=>r.completed_task_bytes!==undefined) ? rows.reduce((sum,r)=>sum+r.completed_task_bytes!,0) : undefined;
  }
  name(n: string) { return n === 'NONE' ? 'Disconnected' : n; }
  minutes(t: number) { return (t / 60000).toFixed(2); }
  correctMatured() { const e = this.matured; return !!e && (this.model === 'velocity' ? e.velocity_exit : e.hold_exit) === e.actual_exit; }
  number(v: number | string | undefined) { return v===undefined ? 'Not recorded' : typeof v === 'number' ? v.toLocaleString('en-US') : v; }
  choose(i: number): void { this.pause(); this.exactReplayTime=null; this.index = Math.max(0, Math.min(this.run.frames.length - 1, i)); }
  seek(event: Event): void { this.seekLoadTime(Number((event.target as HTMLInputElement).value)); }
  nextConnection(): void {
    const o = this.run.observations.find(o => o.time_ms > this.replayTimeMs && o.current_node !== o.previous_node);
    this.seekLoadTime(o ? o.time_ms : this.replayEndMs);
  }
  play(): void {
    if (this.timer !== undefined) {
      this.advanceClock(performance.now());
      this.pause();
      return;
    }
    if (!this.replayEndMs) return;
    if (this.replayTimeMs >= this.replayEndMs) this.setReplayTime(0);
    this.simulationOrigin = this.replayTimeMs;
    this.clockOrigin = performance.now();
    this.timer = setInterval(() => this.advanceClock(performance.now()), 125);
  }
  setReplaySpeed(speed: number): void {
    if (!this.replaySpeeds.includes(speed) || speed === this.replaySpeed) return;
    if (this.timer !== undefined) {
      const now = performance.now();
      this.advanceClock(now);
      this.simulationOrigin = this.replayTimeMs;
      this.clockOrigin = now;
    }
    this.replaySpeed = speed;
  }
  private advanceClock(now: number): void {
    const elapsed = Math.max(0, now - this.clockOrigin);
    this.setReplayTime(this.simulationOrigin + Math.floor(elapsed * this.replaySpeed));
    if (this.replayTimeMs >= this.replayEndMs) this.pause();
  }
  pause(): void { if (this.timer !== undefined) clearInterval(this.timer); this.timer = undefined; }
  chartX(t: number) { const frames = this.run.frames, a = frames[0].time_ms, b = frames[frames.length - 1].time_ms; return 60 + 800 * (t - a) / (b - a); }
  chartTime(i: number) { const frames = this.run.frames, a = frames[0].time_ms, b = frames[frames.length - 1].time_ms; return a + (b - a) * i / 3; }
  loadTime(i: number): number {
    const first=Math.min(this.run.frames[0].time_ms,this.resourceViewTime);
    const end=this.loadWindowMinutes ? Math.max(first+1,this.resourceViewTime) : this.replayEndMs;
    const start=this.loadWindowMinutes ? Math.max(first,end-this.loadWindowMinutes*60000) : first;
    return start+(end-start)*i/3;
  }
  loadX(t: number) { return 50+370*(t-this.loadTime(0))/Math.max(1,this.loadTime(3)-this.loadTime(0)); }
  private ensureLoadScales(): void {
    const frames = this.run.frames;
    if (this.loadFrames === frames && this.loadPathIndex===this.displayedIndex && this.loadReplayTime===this.resourceViewTime && this.loadWindow===this.loadWindowMinutes) return;
    const known=frames.slice(0,this.displayedIndex+1).filter(f=>f.sample_kind==='OBSERVATION');
    const first=known.findIndex(f=>f.time_ms>=this.loadTime(0));
    // Carry a step across the left edge only if an observation exists in the window.
    // Never extend the last observation through the unsampled final drain interval.
    this.visibleLoadFrames=first<0 ? [] : known.slice(Math.max(0,first-1));
    let tasks=1, waiting=1,runningBytes=1,completedBytes=1;
    for (const frame of this.visibleLoadFrames) for (const node of this.run.nodes) {
      tasks=Math.max(tasks,nodeCounter(frame,node.name,'running_tasks') ?? 0);
      waiting=Math.max(waiting,nodeCounter(frame,node.name,'waiting_assignment_bytes') ?? 0);
      runningBytes=Math.max(runningBytes,nodeCounter(frame,node.name,'running_task_bytes')??0);
      completedBytes=Math.max(completedBytes,nodeCounter(frame,node.name,'completed_task_bytes')??0);
    }
    this.loadMaxima={running_tasks:Math.ceil(tasks/3)*3, waiting_assignment_bytes:Math.ceil(waiting/300)*300,running_task_bytes:Math.ceil(runningBytes/300)*300,completed_task_bytes:Math.ceil(completedBytes/300)*300};
    this.loadFrames=frames; this.loadPathIndex=this.displayedIndex; this.loadReplayTime=this.resourceViewTime; this.loadWindow=this.loadWindowMinutes;
    this.loadPaths.clear();
  }
  loadValue(node:string):number|undefined {return nodeCounter(this.frame,node,this.loadMetric);}
  get loadMetricLabel():string {return {waiting_assignment_bytes:'Queued data (bytes)',running_tasks:'Running tasks',running_task_bytes:'Running task input (bytes)',completed_task_bytes:'Completed task input (bytes, cumulative)'}[this.loadMetric];}
  get loadMetricDescription():string {return {waiting_assignment_bytes:'Bytes waiting for assignment to compute.',running_tasks:'Tasks currently executing.',running_task_bytes:'Input bytes assigned to tasks still executing; this is not remaining compute work.',completed_task_bytes:'Input bytes of completed tasks, accumulated since the start of the run.'}[this.loadMetric];}
  maximum(key: LoadMetric) { this.ensureLoadScales(); return this.loadMaxima[key]; }
  chartY(v: number, key: LoadMetric) { return 140-v/this.maximum(key)*110; }
  chartPath(node: string, key: LoadMetric) {
    this.ensureLoadScales();
    const cacheKey=JSON.stringify([node,key]), cached=this.loadPaths.get(cacheKey);
    if (cached!==undefined) return cached;
    let path='', connected=false;
    for (const frame of this.visibleLoadFrames) {
      const value=nodeCounter(frame,node,key);
      if (value===undefined || !Number.isFinite(value)) { connected=false; continue; }
      const x=this.loadX(Math.max(frame.time_ms,this.loadTime(0))), y=this.chartY(value,key);
      path+=connected ? `H${x}V${y}` : `M${x},${y}`; connected=true;
    }
    this.loadPaths.set(cacheKey,path);
    return path;
  }
}

import {NetworkAllocationComponent} from '../network-allocation/network-allocation.component';
import {VmExecutionComponent} from '../vm-execution/vm-execution.component';
import {CommonModule} from '@angular/common';
import {Component,EventEmitter,Input,NgZone,OnChanges,OnDestroy,Output,SimpleChanges} from '@angular/core';
import {ControlHistoryChartComponent} from './control-history-chart.component';
import {FormsModule} from '@angular/forms';
import {ElectronService} from '../../services/electron/electron.service';
import {MobilityNode} from '../../shared/MobilityRun';
import {loadModelProgress, LoadModelProgress} from '../../shared/node-load-progress';
import {LOAD_HISTORY_MINUTES} from '../../shared/node-load-chart';
import {NodeLoadRun} from '../../shared/NodeLoadRun';
import {controlForecastCurve} from '../../shared/control-forecast-curve';
import {ControlChartReplay} from '../../shared/control-chart-replay';
import {ControlChartPoint,ControlChartDecision,NodeControlRequest,NodeControlData} from '../../shared/NodeControl';
import {allocationLimitText,byteText,cityText,clearanceText,decisionText,forecastText,memoryText,timeText,terminalRelease} from '../../shared/node-control-display';

@Component({selector:'app-node-control',standalone:true,imports:[CommonModule,FormsModule,ControlHistoryChartComponent,VmExecutionComponent,NetworkAllocationComponent],
  templateUrl:'./node-control.component.html',styleUrls:['./node-control.component.scss','./node-control-charts.scss','./node-control-layout.scss','./linked-forecast.scss']})
export class NodeControlComponent implements OnChanges,OnDestroy {
  @Input() runId=''; @Input() nodes:MobilityNode[]=[]; @Input() nodeId=''; @Input() time=0;
  @Input() nodeLoad?:NodeLoadRun;
  @Input() queryNodeId?: string;
  @Output() dataChange=new EventEmitter<NodeControlData|null>();
  curve=controlForecastCurve(undefined,'',null,0);
  @Output() nodeChange=new EventEmitter<string>();
  @Output() seekTime=new EventEmitter<number>();
  @Input() displayScope='all';
  @Input() active=true;
  @Input() linkedWorkspace=false;
  @Input() referenceOnly=false;
  stages: {model: string; progress: LoadModelProgress}[] = [];
  chartPoints: ControlChartPoint[] = [];
  chartDecision: ControlChartDecision | null = null;
  chartTruncated = false;
  private readonly chartReplay = new ControlChartReplay();
  chartTime = 0;
  networkData: NodeControlData | null = null;
  private loadedHistoryMs = -1;
  get detailTime(): number { return this.data?.cutoffMs ?? this.time; }
  readonly changeKey = (_index: number, entry: {decisionId: string}) => entry.decisionId;
  readonly stageKey = (_index: number, entry: {model: string}) => entry.model;
  wideForecast=false;
  capacityHistoryVisible = false;
  capacitySummary = '';

  private summarizeCapacity(points: ControlChartPoint[]): string {
    if (!points.length) return 'No recorded VM counts in this window.';
    const last = points[points.length-1];
    const totals = last.requested+' requested · '+last.approved+' approved · '+last.capacity.ready+' ready';
    if (points.length===1) return totals+' at '+timeText(last.atMs)+'.';
    for (let i=points.length-1; i>0; i--) {
      const row = points[i], prior = points[i-1];
      if (row.requested!==prior.requested || row.approved!==prior.approved || row.capacity.ready!==prior.capacity.ready)
        return totals+'. Last recorded change at '+timeText(row.atMs)+'.';
    }
    return totals+' throughout the displayed samples.';
  }
  get canShowCharts(): boolean {
    const status = this.data?.recordingStatus;
    return this.active && !!this.selectedId && (!status || status==='COMPLETE' || status==='INCOMPLETE');
  }
  overviewOpen=false;
  data:NodeControlData|null=null; loading=false; error=''; historyMinutes=LOAD_HISTORY_MINUTES;
  private generation=0; private timer?:ReturnType<typeof setTimeout>;
  readonly memory=memoryText; readonly bytes=byteText; readonly minutes=timeText; readonly city=cityText; readonly forecastLabel=forecastText;
  private scopeRun = '';
  private scopeNode = '';
  private inFlight = false;
  private pending = false;
  reason='';
  readonly allocationLimit=allocationLimitText;
  readonly clearanceTime=clearanceText;
  constructor(private electron:ElectronService,private zone:NgZone) {}
  get selectedId():string {return this.nodes.some(n=>n.name===this.nodeId)?this.nodeId:(this.linkedWorkspace?'':this.nodes[0]?.name??'');}
  get decision(){return this.selectedId && (!this.data?.nodeId || this.data.nodeId === this.selectedId) ? this.data?.latest : null;}
  get loadNode() { return this.nodeLoad?.nodes.find(node => node.node_id === this.selectedId); }
  get configuredVmSizes(): string {
    return this.data?.overview?.find(n=>n.nodeId===this.selectedId)?.vmSizesBytes?.map(memoryText).join(' / ') ?? '';
  }
  get releasing():boolean {return terminalRelease(this.decision);}
  get historicalTarget():boolean {return !!this.decision?.applied && (this.decision.finished || this.releasing);}
  get observation(){return this.decision?.actual??this.decision?.before;}
  get role():string {return (this.nodes.find(n=>n.name===this.selectedId)?.role==='cloud' || this.selectedId.endsWith('_cloud'))?'Cloud':'Fog';}
  get coverageUnavailable():boolean {return this.decision?.mobility.coverageKind==='NOT_APPLICABLE';}
  get mobilitySources():string {
    const groups=new Map<string,number>();
    for(const row of this.decision?.mobility.rows??[]){const f=row.forecast;if(!f.model)continue;
      const label=f.model+(f.version?' '+f.version:'')+(f.selectionReason==='PREFERRED_NOT_QUALIFIED_OR_UNAVAILABLE'?' (fallback for '+f.preference+')':'');
      groups.set(label,(groups.get(label)??0)+1);}
    return [...groups].map(([label,count])=>`${label} · ${count} device${count===1?'':'s'}`).join(' / ')||(this.decision?.samplingEnded?'Prediction sampling ended':'No available forecast');
  }
  get arrivalForecasts() {
    return this.decision?.mobility.rows.filter(row => row.connectionArrival) ?? [];
  }
  get canReviewForecastDecision():boolean {
    const at=this.data?.lastForecastDecisionMs;
    return at!=null && at<this.time;
  }
  reviewForecastDecision():void {
    if(this.canReviewForecastDecision)this.seekTime.emit(this.data!.lastForecastDecisionMs!);
  }
  ngOnChanges(changes?: SimpleChanges): void {
    if (!changes || Object.keys(changes).some(key => !['displayScope','nodeLoad'].includes(key))) this.schedule();
    else this.updateCharts();
    this.updateStages();
  }
  private updateStages(): void {
    const load = this.nodeLoad;
    const node = load?.nodes.find(item => item.node_id === this.selectedId);
    this.stages = [];
    if (!this.active || !load || !node) return;
    const lastSample = node.samples.at(-1)?.time_ms;
    for (const model of load.models) {
      const progress = loadModelProgress(load, node, model, this.detailTime, lastSample !== undefined && this.detailTime > lastSample);
      if (progress) this.stages.push({model, progress});
    }
  }
  private updateCharts(): void {
    const node = this.active ? this.selectedId : '';
    const history = this.historyMinutes * 60000;
    let display = node ? this.chartReplay.select(node, this.time, history) : undefined;
    const saved = this.data?.nodeId === node ? this.data : null;
    this.chartTime = this.time;
    // A compact window can follow the slider before the full VM/host record arrives.
    // On a cache miss the chart retains the timestamp of its last complete view.
    if (!display && saved?.cutoffMs != null) {
      this.chartTime = saved.cutoffMs;
      display = this.chartReplay.select(node, this.chartTime, history);
    }
    this.chartPoints = display?.points ?? saved?.series ?? [];
    this.capacitySummary = this.summarizeCapacity(this.chartPoints);
    this.chartDecision = display ? display.decision : saved?.latest ?? null;
    this.chartTruncated = display?.truncated ?? !!saved?.historyTruncated;
    this.curve = controlForecastCurve(this.nodeLoad, node, this.chartDecision, this.chartTime);
  }
  actionSummary(actions:string[]):string {const counts=new Map<string,number>();for(const a of actions)counts.set(a,(counts.get(a)??0)+1);return [...counts].map(([a,n])=>a+(n>1?' × '+n:'')).join(', ')||'State / model update';}
  percent(value:number|null|undefined,limit:number|undefined):string {return value==null||!limit?'—':(100*value/limit).toFixed(1)+'%';}
  selectNode(id:string):void {this.nodeChange.emit(id);}
  schedule(): void {
    // When a followed device has never connected, load the shared overview without
    // treating the node used for that query as the device's resource owner.
    const node = this.active ? ((this.queryNodeId ?? this.selectedId) || this.nodes[0]?.name || '') : '';
    if (this.runId !== this.scopeRun || !this.active) {
      this.chartReplay.clear();
      this.networkData = null;
      this.data = null;
    }
    if (this.scopeRun !== this.runId || this.scopeNode !== node) {
      this.invalidateRequests();
      this.scopeRun = this.runId;
      this.scopeNode = node;
    }
    if (this.data && this.data.nodeId !== this.selectedId && this.data.nodeId !== node) this.data = null;
    this.error = '';
    this.updateCharts();
    const loaded = this.data?.nodeId === node && this.data.cutoffMs === this.time &&
      this.loadedHistoryMs === this.historyMinutes * 60000;
    this.pending = !!this.runId && !!node && !loaded;
    this.loading = this.inFlight || this.pending;
    if (this.pending) this.scheduleRead();
  }

  private invalidateRequests(): void {
    ++this.generation;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.inFlight = false;
    this.pending = false;
  }

  private scheduleRead(): void {
    if (this.inFlight || !this.pending || this.timer !== undefined) return;
    // The timer is set by the first input in a burst. New inputs replace the
    // requested time without postponing the read until pointer-up.
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.pending) return;
      this.pending = false;
      this.inFlight = true;
      this.readSnapshot(this.generation);
    }, 16);
  }

  private async readSnapshot(generation: number): Promise<void> {
    const request: NodeControlRequest = {runId:this.runId, nodeId:this.scopeNode, cutoffMs:this.time,
      historyMs:this.historyMinutes * 60000, includeChartWindow:!this.chartReplay.covers(this.scopeNode, this.time)};
    try {
      const result = await this.electron.readNodeControl(request);
      if (generation !== this.generation) return;
      if (result.recordingStatus === 'SUPERSEDED') throw new Error('The selected result changed. Select a replay time to refresh.');
      if (result.runId && (result.runId !== request.runId || result.nodeId !== request.nodeId || result.cutoffMs !== request.cutoffMs)) {
        throw new Error('The returned control data belongs to a different replay selection.');
      }
      this.zone.run(() => {
        // Only compact chart evidence may be reused across cutoffs. The map and
        // detailed VM/host data below retain their own recorded snapshot time.
        const {chartWindow, ...snapshot} = result;
        if (chartWindow && result.runId === request.runId) this.chartReplay.remember(chartWindow);
        const at = request.cutoffMs, target = this.time, prior = this.data?.cutoffMs;
        // A slow read may still advance toward the slider. Never apply an overshoot
        // after a direction change, or a late response from another run or city.
        const advancing = prior == null ? at < target : (prior < at && at < target) || (target < at && at < prior);
        if (request.historyMs === this.historyMinutes * 60000 && (at === target || (snapshot.latest && advancing))) {
          const frame = {...snapshot, runId:request.runId, nodeId:request.nodeId, cutoffMs:at};
          this.data = frame;
          this.networkData = frame;
          this.loadedHistoryMs = request.historyMs;
          this.reason = frame.latest ? decisionText(frame.latest) : '';
          this.updateStages();
          this.dataChange.emit(frame);
        }
        this.updateCharts();
      });
    } catch (error) {
      if (generation === this.generation && request.cutoffMs === this.time) this.zone.run(() => {
        this.error = String((error as Error)?.message ?? error);
        this.chartReplay.clear();
        this.data = null;
        this.networkData = null;
        this.updateCharts();
        this.dataChange.emit(null);
      });
    } finally {
      if (generation === this.generation) this.zone.run(() => {
        this.inFlight = false;
        this.loading = this.pending;
        this.scheduleRead();
      });
    }
  }

  ngOnDestroy(): void {
    this.invalidateRequests();
    this.chartReplay.clear();
  }
}

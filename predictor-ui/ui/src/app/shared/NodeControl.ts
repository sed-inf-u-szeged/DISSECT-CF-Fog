export interface NodeControlRequest { runId:string; nodeId:string; cutoffMs:number; historyMs:number; includeChartWindow?:boolean; }
export interface ControlCapacity {
  reserved:number; ready:number; notReady:number; draining:number; busy:number;
  brokerReady:boolean; cores:number; memoryBytes:number; processingPerMs?:number;
}
export interface ControlObservation {
  atMs:number; queuedBytes:number; runningTasks:number; runningBytes:number;
  completedTasks:number; completedBytes:number; capacity:ControlCapacity;
}
export interface ControlResources {cores:number;memoryBytes:number;processingPerMs:number;}
export interface ControlVm {
  id:number;applicationId:string;hostIndex:number|null;state:string;ready:boolean;busy:boolean;draining:boolean;
  allocated:ControlResources|null;
  previousTask?:{atMs:number;startedAtMs:number;inputBytes:number;lastSeenAtMs:number;progress:number|null;completedAtMs?:number|null};
  task:{inputBytes:number;startedAtMs:number;initialWork:number;remainingWork:number;accountedAtMs:number|null;registered:boolean;progress:number|null;completedAtMs?:number|null}|null;
}
export interface ControlExecution {
  untilMs?:number|null;
  atMs:number;remainingWork:number|null;instances:ControlVm[];broker:ControlVm|null;
  hosts:{index:number;state:string;total:ControlResources;free:ControlResources;available:ControlResources}[];
}
export interface ControlForecast {
  predictedPosition?:{latitude:number;longitude:number}|null;observedPosition?:{latitude:number;longitude:number}|null;
  publishedAtMs?:number|null;
  derivation?:string|null; sourceTargetMs?:number|null;
  preference?:string|null; selectionReason?:string|null;
  status:string; current:boolean; model:string|null; version:string|null;
  originMs:number|null; selectedAtMs:number|null; targetMs:number|null; queuedBytes:number|null;
}
export interface ControlMobilityRow {
  deviceId:string; geometry:string; forecast:ControlForecast;
  connectionChange:string; connectionArrival:boolean; connectionStatus:string;
}
export interface ControlMobility {
  counts:{ENTER:number;LEAVE:number;STAY:number;OUTSIDE:number;UNCERTAIN:number;NOT_APPLICABLE:number};
  total:number; currentCount:number; connectionArrivals:number; expectedConnectionArrivals:number;
  targetFromMs:number|null; targetToMs:number|null; coverageKind:string; radiusMeters:number|null;
  rows:ControlMobilityRow[]; rowsTruncated:boolean;
}
export interface ControlMeasure { status:string; value:number|null; }
export interface ControlDecision {
  workRequested?:number|null;
  previousDecision?:{atMs:number;requested:number;approved:number;ready:number}|null;
  candidates?:{capacity:number;current:ControlMeasure;forecast:ControlMeasure}[];
  atMs:number; decisionId:string; applied:boolean; finished:boolean; samplingEnded:boolean;
  execution?:ControlExecution|null;
  producersSettled?:boolean; terminalNode?:boolean;
  before:ControlObservation; actual:ControlObservation|null; requested:number; approved:number;
  estimable:boolean; workload:ControlForecast; mobility:ControlMobility;
  demandReasons:string[]; allocationReasons:string[];
  clearance:{current:ControlMeasure;forecast:ControlMeasure}|null;
  events:Record<string,unknown>[]; error:string|null;
}
export interface ControlPoint extends ControlObservation {requested:number;approved:number;}
export type ControlChartPoint = Pick<ControlPoint,'atMs'|'queuedBytes'|'requested'|'approved'> & {
  capacity: Pick<ControlCapacity,'ready'>;
};
export interface ControlChartDecision {
  atMs: number;
  workload: Pick<ControlForecast,'status'|'model'|'version'|'originMs'|'publishedAtMs'|'selectedAtMs'|'targetMs'|'queuedBytes'>;
}
export interface ControlChartWindow {
  fromMs: number;
  untilMs: number | null;
  nodes: {nodeId:string; decisions:ControlChartDecision[]; points:ControlChartPoint[]; hasEarlier:boolean}[];
}
export interface NodeControlData {
  /** Optional buffered chart source. Select by node and replay time before display. */
  chartWindow?:ControlChartWindow;
  /** Last confirmed decision with both forecast types, no later than cutoff. */
  lastForecastDecisionMs?:number|null;
  overview?:{hostReservationBytes?:number|null;vmSizesBytes?:number[];nodeId:string;atMs:number;applied:boolean;observation:ControlObservation|null;requested:number;approved:number;workload:ControlForecast;expectedArrivals:number;mobility?:ControlMobility}[];
  budget?:{memoryCommittedBytes?:number|null;processingLimit:number;memoryLimitBytes:number;processingUsed:number|null;memoryUsedBytes:number|null};
  changes?:{atMs:number;decisionId:string;mobilityModel:string;workloadModel:string;requested:number;approved:number;ready:number;actions:string[];reasons:string[]}[];
  changesTruncated?:boolean;
  recordingStatus:'COMPLETE'|'INCOMPLETE'|'NOT_RECORDED'|'NODE_NOT_RECORDED'|'SUPERSEDED';
  runId?:string; nodeId?:string; cutoffMs?:number; latest?:ControlDecision|null;
  series?:ControlPoint[]; historyTruncated?:boolean;
  config?:{maxInstances:number;horizonMs:number;clearanceTargetMs:number};
}

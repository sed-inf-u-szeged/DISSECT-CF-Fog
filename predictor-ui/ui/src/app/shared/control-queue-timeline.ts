import {ControlChartDecision, ControlChartPoint} from './NodeControl';
import {LoadNode} from './NodeLoadRun';
import {ControlCurve} from './control-forecast-curve';
import {LOAD_FUTURE_MINUTES, loadCanvasPoints} from './node-load-chart';
import {framesAt, LoadPlotPoint} from './node-load-comparison';

type Frames = ReturnType<typeof framesAt>;
const minute = 60000;
const frameCache = new WeakMap<LoadNode, Map<string, Frames>>();

function historyFrames(node: LoadNode, model: string, interval: number): Frames {
  let index = frameCache.get(node);
  if (!index) {
    index = new Map();
    frameCache.set(node, index);
  }
  const key = model + '/' + interval;
  let frames = index.get(key);
  if (!frames) {
    frames = framesAt(node, [model], Infinity, interval);
    index.set(key, frames);
  }
  return frames;
}

/** One selected decision, on the same queued-byte timeline as the prediction page. */
export function controlQueueTimeline(node: LoadNode | undefined, interval: number, decision: ControlChartDecision | null | undefined,
    curve: ControlCurve | undefined, snapshots: ControlChartPoint[], time: number, historyMs: number) {
  const samples = node?.samples ?? [];
  const block = curve?.points ?? [];
  const f = decision?.workload;
  const eligible = !!decision && decision.atMs<=time && (block.length>0 ||
    (!curve && (!f?.status || f.status==='AVAILABLE') && (f?.selectedAtMs==null || f.selectedAtMs<=decision.atMs)));
  const start = historyMs>0 ? Math.max(0,time-historyMs) : samples.length ? 0 : Math.min(time,snapshots[0]?.atMs ?? time);
  const end = samples.length ? (historyMs>0 ? start+historyMs : time) + LOAD_FUTURE_MINUTES*minute
    : Math.max(start+1,time,eligible ? f?.targetMs ?? 0 : 0,block.at(-1)?.atMs ?? 0);
  const actual = samples.filter(p => p.time_ms >= start && p.time_ms <= time)
    .map(p => ({time:p.time_ms, value:p.value, group:'actual'}));
  const lastSample = samples.at(-1)?.time_ms;
  // Controller checkpoints use a different clock. Draw a separately named series
  // for settlement or for legacy exports without a workload sample stream.
  const checkpoints = snapshots.filter(p => p.atMs >= start && p.atMs <= time &&
    (lastSample === undefined || p.atMs > lastSample));
  const earlier = new Map<number, LoadPlotPoint>();
  const future: LoadPlotPoint[] = [];
  const target = eligible && f?.targetMs != null && f.queuedBytes != null &&
    f.targetMs >= start && f.targetMs <= end ? {x:f.targetMs / minute, y:f.queuedBytes} : null;
  if (block.length > 1 && f?.model && f.originMs != null) {
    if (node) {
      for (const frame of historyFrames(node, f.model, interval)) {
        if (frame.origin >= f.originMs) break;
        const vector = frame.vectors.get(f.model);
        if (!vector || vector[0].version !== f.version || vector.at(-1)!.target_ms < start) continue;
        for (const p of vector) {
          if (p.target_ms >= start && p.target_ms <= time) earlier.set(p.target_ms, {
            time:p.target_ms, value:p.predicted_bytes, group:String(frame.origin), origin:frame.origin, version:p.version, lead:p.lead_steps
          });
        }
      }
    }
    for (const p of block) {
      if (p.atMs < start || p.atMs > end) continue;
      const point = {time:p.atMs, value:p.value, group:String(f.originMs), origin:f.originMs,
        version:f.version ?? undefined, lead:(p.atMs-f.originMs)/interval};
      if (p.atMs <= time) earlier.set(p.atMs, point);
      else future.push(point);
    }
  }
  const past = [...earlier.values()].sort((a,b) => a.time-b.time);
  let largest = Math.max(1, target?.y ?? 0);
  for (const series of [actual, past, future]) for (const p of series) largest = Math.max(largest, p.value);
  for (const p of checkpoints) largest = Math.max(largest, p.queuedBytes);
  const magnitude = 10 ** Math.floor(Math.log10(largest));
  return {start, end, top:Math.ceil(largest/magnitude)*magnitude, actual:loadCanvasPoints(actual,0,interval),
    earlier:loadCanvasPoints(past,0,interval), future:loadCanvasPoints(future,0,interval),
    checkpoints, hasSamples:samples.length>0, target};
}

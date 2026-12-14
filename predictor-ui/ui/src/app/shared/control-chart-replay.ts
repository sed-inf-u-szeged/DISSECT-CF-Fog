import type {ControlChartWindow, ControlChartDecision, ControlChartPoint} from './NodeControl';

function endAt(rows: {atMs: number}[], time: number): number {
  let low = 0, high = rows.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (rows[middle].atMs <= time) low = middle + 1;
    else high = middle;
  }
  return low;
}

export interface ChartSelection {
  points: ControlChartPoint[];
  decision: ControlChartDecision | null;
  truncated: boolean;
}

// One component owns one saved run. Read-ahead stays private to this cache.
// Components receive only observations and model decisions up to their cursor.
export class ControlChartReplay {
  private windows: ControlChartWindow[] = [];

  clear(): void { this.windows = []; }

  remember(window: ControlChartWindow): void {
    this.windows = [window, ...this.windows.filter(w =>
      w.fromMs !== window.fromMs || w.untilMs !== window.untilMs ||
      w.nodes[0]?.nodeId !== window.nodes[0]?.nodeId)].slice(0, 6);
  }

  private entryAt(node: string, time: number) {
    for (const window of this.windows) {
      if (time < window.fromMs || (window.untilMs !== null && time >= window.untilMs)) continue;
      const entry = window.nodes.find(n => n.nodeId === node);
      if (entry) return entry;
    }
    return undefined;
  }

  covers(node: string, time: number): boolean { return !!this.entryAt(node, time); }

  decisionAt(node: string, time: number): ControlChartDecision | null {
    const entry = this.entryAt(node, time);
    return entry?.decisions[endAt(entry.decisions, time) - 1] ?? null;
  }

  select(node: string, time: number, historyMs: number): ChartSelection | undefined {
    const entry = this.entryAt(node, time);
    if (!entry) return undefined;
    const end = endAt(entry.points, time);
    const from = historyMs > 0 ? Math.max(0, time - historyMs) : 0;
    const start = endAt(entry.points, from - 1);
    const visible = Math.max(start, end - 3000);
    return {
      points: entry.points.slice(visible, end),
      decision: entry.decisions[endAt(entry.decisions, time) - 1] ?? null,
      truncated: visible > start || (entry.hasEarlier && start === 0 && (entry.points[0]?.atMs ?? 0) > from)
    };
  }
}

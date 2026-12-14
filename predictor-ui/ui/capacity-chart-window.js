'use strict';

// Chart history for saved replays. The drill-down query continues to return one
// decision as of its cutoff. Only a chart-window request includes this cache.
const PAGE_DECISIONS = 4096;
const ALL_NODE_LIMIT = 32768;
const HISTORY_LIMIT = 3000;

function upperBound(rows, time) {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].atMs <= time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

class RecordedControlCharts {
  constructor() { this.byNode = new Map(); }

  addPlan(plan) {
    for (const n of plan.nodes) {
      const f = n.workload_forecast, p = f.prediction;
      const workload = {status:f.status, model:p?.model ?? null, version:p?.model_version ?? null,
        originMs:p?.origin_ms ?? null, publishedAtMs:p?.published_at_ms ?? null,
        selectedAtMs:p?.selected_at_ms ?? null, targetMs:p?.target_ms ?? null, queuedBytes:p?.queued_bytes ?? null};
      if (!this.byNode.has(n.node_id)) this.byNode.set(n.node_id, []);
      this.byNode.get(n.node_id).push({atMs:plan.at_ms, workload});
    }
  }

  window(nodeId, time, series) {
    const decisions = this.byNode.get(nodeId) ?? [];
    const allNodes = decisions.length <= PAGE_DECISIONS && decisions.length * this.byNode.size <= ALL_NODE_LIMIT;
    const index = Math.max(0, upperBound(decisions, time) - 1);
    const start = allNodes ? 0 : Math.floor(index / PAGE_DECISIONS) * PAGE_DECISIONS;
    const end = start + PAGE_DECISIONS;
    const fromMs = start === 0 ? 0 : decisions[start].atMs;
    const untilMs = decisions[end]?.atMs ?? null;
    const nodes = [];
    // An ordinary ten-city run fits in one packet. For longer recordings the
    // preceding samples allow an immediate rewind in the displayed history.
    const ids = allNodes && this.byNode.size ? this.byNode.keys() : [nodeId];
    for (const id of ids) {
      const actual = series.get(id) ?? [];
      const before = Math.max(0, upperBound(actual, fromMs - 1) - HISTORY_LIMIT);
      const after = untilMs === null ? actual.length : upperBound(actual, untilMs - 1);
      const points = actual.slice(before, after).map(p => ({
        atMs:p.atMs, queuedBytes:p.queuedBytes, requested:p.requested, approved:p.approved, capacity:{ready:p.capacity.ready}
      }));
      nodes.push({nodeId:id, decisions:(this.byNode.get(id) ?? []).slice(start, end), points, hasEarlier:before > 0});
    }
    return {fromMs, untilMs, nodes};
  }
}
module.exports = {RecordedControlCharts, upperBound};

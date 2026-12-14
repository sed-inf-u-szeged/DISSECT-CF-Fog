import {MobilityObservation} from './MobilityRun';
import {lastKnownIndex, MapPoint, mapProjection} from './mobility-map';

export type TrailMode = 'off' | 'current' | 'custom' | 'all';
export interface TrailSelection {mode: TrailMode; ids: readonly number[];}
export interface TrailPiece {start: number; d: string; bounds: MapPoint[];}

/** Store observed vertices in geographic projection coordinates. The camera moves
 * the SVG group, so zooming or panning never rebuilds recorded paths. */
export class ObservedTrail {
  private points: (MapPoint | null)[] = [];
  private coordinates: string[] = [];
  private chunks = new Map<number, TrailPiece>();
  private lastRow?: MobilityObservation;
  private first = -1;
  private last = -1;
  private visible: TrailPiece[] = [];
  private readonly chunkSize = 64;

  constructor(private rows: readonly MobilityObservation[], private project: ReturnType<typeof mapProjection>,
              private intervalMs: number) {}

  at(time: number, minutes: number): TrailPiece[] {
    const rows = this.rows;
    if (this.points.length && this.lastRow !== rows[this.points.length - 1]) {
      this.points = [];
      this.coordinates = [];
      this.chunks.clear();
      this.first = this.last = -1;
      this.visible = [];
    }
    const last = lastKnownIndex(rows, time);
    if (last < 0) return [];
    let first = 0;
    if (minutes > 0) {
      const from = rows[last].time_ms - minutes * 60000;
      first = lastKnownIndex(rows, from);
      if (first < 0 || rows[first].time_ms < from) first++;
    }
    if (this.first === first && this.last === last) return this.visible;
    for (let i = this.points.length; i <= last; i++) {
      const row = rows[i];
      const p = Number.isFinite(row.latitude) && Number.isFinite(row.longitude)
        ? this.project(row.latitude, row.longitude) : null;
      this.points.push(p);
      this.coordinates.push(p ? p.x.toFixed(2) + ',' + p.y.toFixed(2) : '');
    }
    this.lastRow = rows[this.points.length - 1];
    const pieces: TrailPiece[] = [];
    let start = first;
    do {
      const end = Math.min(last, (Math.floor(start / this.chunkSize) + 1) * this.chunkSize);
      const full = end - start === this.chunkSize;
      let part = full ? this.chunks.get(start) : undefined;
      if (!part) {
        part = this.makePiece(start, end);
        if (full) this.chunks.set(start, part);
      }
      if (part.bounds.length) pieces.push(part);
      if (end === last) break;
      start = end;
    } while (start < last);
    this.first = first;
    this.last = last;
    this.visible = pieces;
    return pieces;
  }

  private makePiece(start: number, end: number): TrailPiece {
    let d = '', left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
    for (let i = start; i <= end; i++) {
      const p = this.points[i];
      if (!p) continue;
      const elapsed = i > start ? this.rows[i].time_ms - this.rows[i - 1].time_ms : 0;
      // The simulator records one position per sampling interval, even when offline.
      const connects = i > start && this.points[i - 1] && elapsed > 0 && elapsed <= this.intervalMs * 1.5;
      d += connects ? 'L' + this.coordinates[i] : 'M' + this.coordinates[i] + 'h0';
      left = Math.min(left,p.x); right = Math.max(right,p.x);
      bottom = Math.min(bottom,p.y); top = Math.max(top,p.y);
    }
    const bounds = d ? [{x:left, y:bottom}, {x:right, y:top}] : [];
    return {start, d, bounds};
  }
}

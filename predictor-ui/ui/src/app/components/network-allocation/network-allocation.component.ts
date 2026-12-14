import {CommonModule} from '@angular/common';
import {Component, EventEmitter, Input, OnChanges, Output, SimpleChanges} from '@angular/core';
import {MobilityNode} from '../../shared/MobilityRun';
import {NodeControlData} from '../../shared/NodeControl';
import {cityText, memoryText, timeText} from '../../shared/node-control-display';

type AllocationRow = NonNullable<NodeControlData['overview']>[number];

@Component({
  selector: 'app-network-allocation',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './network-allocation.component.html',
  styleUrls: ['./network-allocation.component.scss']
})
export class NetworkAllocationComponent implements OnChanges {
  @Input() runId = '';
  @Input() nodes: MobilityNode[] = [];
  @Input() data: NodeControlData | null = null;
  @Input() selectedId = '';
  @Output() citySelected = new EventEmitter<string>();
  readonly memory = memoryText;
  readonly absolute = Math.abs;
  readonly city = cityText;
  readonly minutes = timeText;
  byCity = new Map<string, AllocationRow>();
  counts: {allocated: number; working: number} | null = null;
  balance: number | null = null;
  limit: number | null = null;

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['runId']) this.limit = null;
    if (this.data?.budget) this.limit = this.data.budget.memoryLimitBytes;
    const rows = this.data?.overview ?? [];
    this.byCity = new Map(rows.map(row => [row.nodeId, row]));
    this.counts = null;
    if (rows.length && rows.every(row => row.applied && row.observation)) {
      this.counts = rows.reduce((total, row) => {
        const capacity = row.observation!.capacity;
        total.allocated += capacity.reserved;
        total.working += capacity.busy;
        return total;
      }, {allocated: 0, working: 0});
    }
    const budget = this.data?.budget;
    this.balance = budget?.memoryCommittedBytes == null ? null : budget.memoryLimitBytes - budget.memoryCommittedBytes;
  }
}

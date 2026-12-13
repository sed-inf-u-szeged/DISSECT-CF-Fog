import { Component, OnInit } from '@angular/core';
import { MatSnackBar } from '@angular/material/snack-bar';
import { MatTableModule } from '@angular/material/table';
import { MatButtonModule } from '@angular/material/button';
import { MatPaginatorModule, PageEvent } from '@angular/material/paginator';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatSnackBarModule } from '@angular/material/snack-bar';
import { CommonModule } from '@angular/common';
import {
  SimulatorJobsService,
  SimulatorJobSummary
} from 'src/app/services/simulator-jobs/simulator-jobs.service';

@Component({
  selector: 'app-simulator-jobs-list',
  templateUrl: './simulator-jobs-list.component.html',
  styleUrls: ['./simulator-jobs-list.component.css'],
  standalone: true,
  imports: [CommonModule, MatTableModule, MatButtonModule, MatPaginatorModule, MatTooltipModule, MatSnackBarModule]
})
export class SimulatorJobsListComponent implements OnInit {
  displayedColumns: string[] = ['createdDate', 'nickname', 'userEmail', 'status', 'actions'];
  items: SimulatorJobSummary[] = [];
  total = 0;
  page = 1;
  limit = 10;
  loading = false;
  showUserColumn = false;

  constructor(private jobsService: SimulatorJobsService, private snackBar: MatSnackBar) {}

  ngOnInit(): void {
    this.load();
  }

  load(): void {
    this.loading = true;
    this.jobsService.list(this.page, this.limit).subscribe({
      next: (res) => {
        this.items = res.items;
        this.total = res.total;
        this.page = res.page;
        this.limit = res.limit;
        this.showUserColumn = this.items.some((j) => !!j.userEmail);
        if (!this.showUserColumn) {
          this.displayedColumns = ['createdDate', 'nickname', 'status', 'actions'];
        } else {
          this.displayedColumns = ['createdDate', 'nickname', 'userEmail', 'status', 'actions'];
        }
        this.loading = false;
      },
      error: () => {
        this.loading = false;
        this.snackBar.open('Could not load simulator jobs.', 'Close', { duration: 4000 });
      }
    });
  }

  onPageChange(ev: PageEvent): void {
    this.page = ev.pageIndex + 1;
    this.limit = ev.pageSize;
    this.load();
  }

  canCancel(row: SimulatorJobSummary): boolean {
    return row.simulatorJobStatus === 'QUEUED' || row.simulatorJobStatus === 'RUNNING';
  }

  cancelJob(row: SimulatorJobSummary): void {
    this.jobsService.cancel(row._id).subscribe({
      next: ({ outcome }) => {
        this.snackBar.open(
          outcome === 'requested'
            ? 'Cancellation requested. The executor checks the request after the simulation returns.'
            : 'Job cancelled.',
          'Close',
          { duration: 5000 }
        );
        this.load();
      },
      error: (err) => {
        const msg = err.error?.message || 'Could not cancel job.';
        this.snackBar.open(msg, 'Close', { duration: 5000 });
      }
    });
  }
}

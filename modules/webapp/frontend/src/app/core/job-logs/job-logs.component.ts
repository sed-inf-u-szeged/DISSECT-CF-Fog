import { Component, OnInit, TemplateRef, ViewChild } from '@angular/core';
import { FormBuilder, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { DatePipe, CommonModule } from '@angular/common';
import { MatTableModule, MatTableDataSource } from '@angular/material/table';
import { MatPaginator, MatPaginatorModule, PageEvent } from '@angular/material/paginator';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatButtonModule } from '@angular/material/button';
import { MatSelectModule } from '@angular/material/select';
import { MatDialog, MatDialogModule } from '@angular/material/dialog';
import {
  JobLogsService,
  JobLogEntry,
  JobLogsParams
} from 'src/app/services/job-logs/job-logs.service';

@Component({
  selector: 'app-job-logs',
  templateUrl: './job-logs.component.html',
  styleUrls: ['./job-logs.component.css'],
  standalone: true,
  imports: [
    CommonModule,
    ReactiveFormsModule,
    DatePipe,
    MatTableModule,
    MatPaginatorModule,
    MatFormFieldModule,
    MatInputModule,
    MatButtonModule,
    MatSelectModule,
    MatDialogModule
  ]
})
export class JobLogsComponent implements OnInit {
  displayedColumns: string[] = ['timestamp', 'user', 'jobId', 'eventType', 'source', 'meta'];
  dataSource = new MatTableDataSource<JobLogEntry>([]);
  total = 0;
  page = 1;
  limit = 25;
  loading = false;
  filterForm: FormGroup;
  eventTypes = [
    '',
    'QUEUED',
    'RUNNING',
    'DONE',
    'FAILED',
    'TIMEOUT',
    'CANCELLED',
    'CANCEL_REQUESTED',
    'CONFIG_CREATED'
  ];

  @ViewChild(MatPaginator) paginator!: MatPaginator;
  @ViewChild('metaDialog') metaDialog!: TemplateRef<unknown>;
  selectedMetaJson = '';

  constructor(
    private jobLogsService: JobLogsService,
    private fb: FormBuilder,
    private dialog: MatDialog
  ) {
    this.filterForm = this.fb.group({
      eventType: [''],
      userId: [''],
      jobId: [''],
      from: [''],
      to: ['']
    });
  }

  ngOnInit(): void {
    this.loadLogs();
  }

  loadLogs(): void {
    this.loading = true;
    const formVal = this.filterForm.value;
    const params: JobLogsParams = {
      page: this.page,
      limit: this.limit
    };
    if (formVal.eventType) {
      params.eventType = formVal.eventType;
    }
    if (formVal.userId && formVal.userId.trim()) {
      params.userId = formVal.userId.trim();
    }
    if (formVal.jobId && formVal.jobId.trim()) {
      params.jobId = formVal.jobId.trim();
    }
    if (formVal.from && formVal.from.trim()) {
      params.from = formVal.from.trim();
    }
    if (formVal.to && formVal.to.trim()) {
      params.to = formVal.to.trim();
    }

    this.jobLogsService.getJobLogs(params).subscribe({
      next: (res) => {
        this.dataSource.data = res.items;
        this.total = res.total;
        this.page = res.page;
        this.limit = res.limit;
        this.loading = false;
      },
      error: () => {
        this.loading = false;
      }
    });
  }

  applyFilters(): void {
    this.page = 1;
    this.loadLogs();
    if (this.paginator) {
      this.paginator.pageIndex = 0;
    }
  }

  onPageChange(event: PageEvent): void {
    this.page = event.pageIndex + 1;
    this.limit = event.pageSize;
    this.loadLogs();
  }

  /** Prefer resolved email; fall back to legacy id / user field. */
  displayUser(entry: JobLogEntry): string {
    if (entry.userEmail) {
      return entry.userEmail;
    }
    if (typeof entry.user === 'string' && entry.user.includes('@')) {
      return entry.user;
    }
    return '–';
  }

  hasMeta(entry: JobLogEntry): boolean {
    return !!entry.meta && Object.keys(entry.meta).length > 0;
  }

  openMetaDialog(entry: JobLogEntry): void {
    if (!this.hasMeta(entry)) {
      return;
    }
    this.selectedMetaJson = JSON.stringify(entry.meta, null, 2);
    this.dialog.open(this.metaDialog, {
      width: '720px',
      maxWidth: '95vw'
    });
  }
}

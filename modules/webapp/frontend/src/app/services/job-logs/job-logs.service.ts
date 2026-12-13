import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { Observable } from 'rxjs';
import { SERVER_URL } from 'src/app/models/server-api/server-api';

export interface JobLogEntry {
  _id?: string;
  timestamp?: string;
  userId?: string;
  user?: string;
  userEmail?: string | null;
  jobId?: string;
  eventType?: string;
  source?: string;
  meta?: Record<string, unknown>;
}

export interface JobLogsResponse {
  items: JobLogEntry[];
  total: number;
  page: number;
  limit: number;
}

export interface JobLogsParams {
  userId?: string;
  jobId?: string;
  eventType?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}

@Injectable({
  providedIn: 'root'
})
export class JobLogsService {
  private readonly url = `${SERVER_URL}configuration/job-logs`;

  constructor(private http: HttpClient) {}

  getJobLogs(params: JobLogsParams = {}): Observable<JobLogsResponse> {
    let httpParams = new HttpParams();
    if (params.userId != null && params.userId !== '') {
      httpParams = httpParams.set('userId', params.userId);
    }
    if (params.jobId != null && params.jobId !== '') {
      httpParams = httpParams.set('jobId', params.jobId);
    }
    if (params.eventType != null && params.eventType !== '') {
      httpParams = httpParams.set('eventType', params.eventType);
    }
    if (params.from != null && params.from !== '') {
      httpParams = httpParams.set('from', params.from);
    }
    if (params.to != null && params.to !== '') {
      httpParams = httpParams.set('to', params.to);
    }
    if (params.page != null) {
      httpParams = httpParams.set('page', params.page.toString());
    }
    if (params.limit != null) {
      httpParams = httpParams.set('limit', params.limit.toString());
    }
    return this.http.get<JobLogsResponse>(this.url, { params: httpParams });
  }
}

import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { Observable } from 'rxjs';
import { SERVER_URL } from 'src/app/models/server-api/server-api';

export interface SimulatorJobSummary {
  _id: string;
  simulatorJobStatus: string;
  createdDate?: string;
  nickname?: string;
  cancelRequested?: boolean;
  userId?: string | null;
  userEmail?: string | null;
}

export interface SimulatorJobsResponse {
  items: SimulatorJobSummary[];
  total: number;
  page: number;
  limit: number;
}

@Injectable({
  providedIn: 'root'
})
export class SimulatorJobsService {
  private readonly baseUrl = `${SERVER_URL}configuration/jobs`;

  constructor(private http: HttpClient) {}

  list(page = 1, limit = 25): Observable<SimulatorJobsResponse> {
    const params = new HttpParams().set('page', String(page)).set('limit', String(limit));
    return this.http.get<SimulatorJobsResponse>(this.baseUrl, { params });
  }

  cancel(jobId: string): Observable<{ ok: boolean; outcome: 'cancelled' | 'requested' }> {
    return this.http.post<{ ok: boolean; outcome: 'cancelled' | 'requested' }>(`${this.baseUrl}/${jobId}/cancel`, {});
  }
}

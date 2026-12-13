import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { Observable } from 'rxjs';
import { SERVER_URL } from 'src/app/models/server-api/server-api';

export interface EmailSettings {
  _id?: string;
  enabled: boolean;
  subjectTemplate: string;
  bodyHtmlTemplate: string;
}

export interface EmailPlaceholder {
  key: string;
  description: string;
}

export interface EmailSettingsResponse {
  settings: EmailSettings;
  placeholders: EmailPlaceholder[];
}

@Injectable({
  providedIn: 'root'
})
export class EmailSettingsService {

  constructor(private http: HttpClient) {}

  getSettings(): Observable<EmailSettingsResponse> {
    const url = `${SERVER_URL}email-settings`;
    return this.http.get<EmailSettingsResponse>(url, httpOptions);
  }

  updateSettings(settings: Partial<EmailSettings>): Observable<EmailSettings> {
    const url = `${SERVER_URL}email-settings`;
    return this.http.put<EmailSettings>(url, settings, httpOptions);
  }
}

const httpOptions = {
  headers: new HttpHeaders({ 'Content-Type': 'application/json' })
};

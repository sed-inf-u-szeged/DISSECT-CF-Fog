import { Component, OnInit } from '@angular/core';
import { FormBuilder, FormGroup } from '@angular/forms';
import { EmailPlaceholder, EmailSettings, EmailSettingsService } from 'src/app/services/email-settings/email-settings.service';

@Component({
  selector: 'app-email-settings',
  templateUrl: './email-settings.component.html',
  styleUrls: ['./email-settings.component.css']
})
export class EmailSettingsComponent implements OnInit {
  form: FormGroup;
  placeholders: EmailPlaceholder[] = [];

  predefinedTemplates: { id: string; label: string; subject: string; body: string }[] = [
    {
      id: 'minimal',
      label: 'Minimal (status only)',
      subject: 'Job {{jobStatus}} - {{jobId}}',
      body:
        '<p>Your job {{jobId}} has {{jobStatus}}.</p>' +
        '<p>Regards,<br>{{appName}}</p>'
    },
    {
      id: 'standard',
      label: 'Standard (with quota)',
      subject: 'Simulation {{jobStatus}} for {{userEmail}}',
      body:
        '<p>Hello {{userEmail}},</p>' +
        '<p>Your simulation job (ID: {{jobId}}) has finished with status <strong>{{jobStatus}}</strong>.</p>' +
        '<p>Nickname: {{jobNickname}}<br>' +
        'Runtime: {{jobRuntime}} seconds<br>' +
        'Remaining runs: {{remainingQuotaRuns}} / {{maxSimulations}}<br>' +
        'Remaining runtime: {{remainingQuotaRuntimeSeconds}} / {{maxRuntime}} seconds</p>' +
        '<p>Regards,<br>{{appName}}</p>'
    },
    {
      id: 'detailed',
      label: 'Detailed (HTML table)',
      subject: 'Simulation {{jobStatus}} - {{jobNickname}} ({{jobId}})',
      body:
        '<p>Hello {{userEmail}},</p>' +
        '<p>Your simulation job has completed with status <strong>{{jobStatus}}</strong>.</p>' +
        '<table border="1" cellpadding="6" cellspacing="0">' +
        '<tr><th align="left">Job ID</th><td>{{jobId}}</td></tr>' +
        '<tr><th align="left">Nickname</th><td>{{jobNickname}}</td></tr>' +
        '<tr><th align="left">Created</th><td>{{jobCreatedDate}}</td></tr>' +
        '<tr><th align="left">Runtime (s)</th><td>{{jobRuntime}}</td></tr>' +
        '<tr><th align="left">Status</th><td>{{jobStatus}}</td></tr>' +
        '<tr><th align="left">Remaining runs</th><td>{{remainingQuotaRuns}} / {{maxSimulations}}</td></tr>' +
        '<tr><th align="left">Remaining runtime (s)</th><td>{{remainingQuotaRuntimeSeconds}} / {{maxRuntime}}</td></tr>' +
        '</table>' +
        '<p *ngIf="jobErrorMessage">Error message: {{jobErrorMessage}}</p>' +
        '<p>Regards,<br>{{appName}}</p>'
    }
  ];

  isSaving = false;

  constructor(
    private fb: FormBuilder,
    private emailSettingsService: EmailSettingsService
  ) {
    this.form = this.fb.group({
      enabled: [false],
      subjectTemplate: [''],
      bodyHtmlTemplate: ['']
    });
  }

  ngOnInit(): void {
    this.emailSettingsService.getSettings().subscribe(response => {
      const settings: EmailSettings = response.settings || {
        enabled: false,
        subjectTemplate: '',
        bodyHtmlTemplate: ''
      };
      this.placeholders = response.placeholders || [];
      this.form.patchValue({
        enabled: !!settings.enabled,
        subjectTemplate: settings.subjectTemplate || '',
        bodyHtmlTemplate: settings.bodyHtmlTemplate || ''
      });
    });
  }

  applyTemplate(templateId: string): void {
    const template = this.predefinedTemplates.find(t => t.id === templateId);
    if (!template) {
      return;
    }
    this.form.patchValue({
      subjectTemplate: template.subject,
      bodyHtmlTemplate: template.body
    });
  }

  save(): void {
    if (this.form.invalid || this.isSaving) {
      return;
    }
    this.isSaving = true;
    const value = this.form.value;
    const payload: Partial<EmailSettings> = {
      enabled: value.enabled,
      subjectTemplate: value.subjectTemplate,
      bodyHtmlTemplate: value.bodyHtmlTemplate
    };
    this.emailSettingsService.updateSettings(payload).subscribe({
      next: updated => {
        this.isSaving = false;
        this.form.patchValue({
          enabled: !!updated.enabled,
          subjectTemplate: updated.subjectTemplate || '',
          bodyHtmlTemplate: updated.bodyHtmlTemplate || ''
        });
      },
      error: () => {
        this.isSaving = false;
      }
    });
  }
}

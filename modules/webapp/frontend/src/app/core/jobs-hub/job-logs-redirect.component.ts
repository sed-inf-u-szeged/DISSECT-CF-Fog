import { Component, OnInit } from '@angular/core';
import { Router } from '@angular/router';

/**
 * Preserves old /job-logs links by sending admins to the merged hub.
 */
@Component({
  template: ''
})
export class JobLogsRedirectComponent implements OnInit {
  constructor(private router: Router) {}

  ngOnInit(): void {
    this.router.navigate(['/user-configurations'], {
      queryParams: { tab: 'logs' },
      replaceUrl: true
    });
  }
}

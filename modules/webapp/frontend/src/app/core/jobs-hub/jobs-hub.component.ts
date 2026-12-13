import { Component, OnDestroy, OnInit } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { Subscription } from 'rxjs';
import { TokenStorageService } from 'src/app/services/token-storage/token-storage.service';

@Component({
  selector: 'app-jobs-hub',
  templateUrl: './jobs-hub.component.html',
  styleUrls: ['./jobs-hub.component.css']
})
export class JobsHubComponent implements OnInit, OnDestroy {
  selectedTabIndex = 0;
  isAdmin = false;
  private sub?: Subscription;

  constructor(
    private route: ActivatedRoute,
    private router: Router,
    public tokenService: TokenStorageService
  ) {}

  ngOnInit(): void {
    this.isAdmin = this.tokenService.getUser()?.role === 'admin';
    this.sub = this.route.queryParamMap.subscribe((params) => {
      if (params.get('tab') === 'logs' && this.isAdmin) {
        this.selectedTabIndex = 1;
      }
    });
  }

  ngOnDestroy(): void {
    this.sub?.unsubscribe();
  }

  onTabChange(index: number): void {
    this.selectedTabIndex = index;
    if (index === 1 && this.isAdmin) {
      this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { tab: 'logs' },
        queryParamsHandling: 'merge'
      });
    } else {
      this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { tab: null },
        queryParamsHandling: 'merge'
      });
    }
  }
}

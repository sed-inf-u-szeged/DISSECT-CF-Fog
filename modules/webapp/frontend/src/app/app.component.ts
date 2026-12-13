import { Component, HostListener, OnInit, ViewChild } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { MatSidenav } from '@angular/material/sidenav';
import { TokenStorageService } from './services/token-storage/token-storage.service';
import { SERVER_URL } from './models/server-api/server-api';

@Component({
  selector: 'app-root',
  templateUrl: './app.component.html',
  styleUrls: ['./app.component.css']
})
export class AppComponent implements OnInit {
  public title = 'DISSECT-CF-Fog-WebApp';
  public isLinear = false;
  public shouldOpenSidenav = true;
  public isBigScreen = true;
  public isLoggedIn = true;

  @ViewChild('sidenav') public sidenav: MatSidenav;

  constructor(
    public tokenStorageService: TokenStorageService,
    private http: HttpClient
  ) {}

  public ngOnInit(): void {
    this.isBigScreen = window.innerWidth > 1000;
    this.refreshUserSession();
  }

  private refreshUserSession(): void {
    if (!this.tokenStorageService.getToken()) {
      return;
    }
    this.http.get<any>(`${SERVER_URL}user/me`).subscribe(user => {
      if (user) {
        this.tokenStorageService.saveUser({
          id: user._id,
          email: user.email,
          accessToken: this.tokenStorageService.getToken(),
          role: user.role
        });
      }
    });
  }

  /**
   * Listener for window size changing which sets the boolean variable
   */
  @HostListener('window:resize', ['$event'])
  public onResize(event): void {
    this.isBigScreen = event.target.innerWidth > 1000;
  }

  public toggleExpanded(): void {
    if (this.sidenav) {
      this.sidenav.toggle();
    }
  }
}

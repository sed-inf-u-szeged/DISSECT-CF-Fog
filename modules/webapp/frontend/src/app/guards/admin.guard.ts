import { Injectable } from '@angular/core';
import { CanActivate, Router } from '@angular/router';
import { TokenStorageService } from '../services/token-storage/token-storage.service';

@Injectable({
  providedIn: 'root'
})
export class AdminGuard implements CanActivate {
  constructor(private tokenStorageService: TokenStorageService, private router: Router) {}

  public canActivate(): boolean {
    const user = this.tokenStorageService.getUser();
    if (user?.role === 'admin') {
      return true;
    }
    this.router.navigate(['/home']);
    return false;
  }
}

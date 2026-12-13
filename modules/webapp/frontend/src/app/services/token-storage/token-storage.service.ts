import { Injectable } from '@angular/core';
import { BehaviorSubject, Observable } from 'rxjs';
import { SignInResponse } from 'src/app/models/server-api/server-api';

const TOKEN_KEY = 'auth-token';
const USER_KEY = 'auth-user';

function loadUser(): SignInResponse | null {
  try {
    const raw = sessionStorage.getItem(USER_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

@Injectable({
  providedIn: 'root'
})
export class TokenStorageService {
  private tokenSubject = new BehaviorSubject<string>(sessionStorage.getItem(TOKEN_KEY));
  public userToken$ = this.tokenSubject.asObservable();

  private userSubject = new BehaviorSubject<SignInResponse | null>(loadUser());
  public user$: Observable<SignInResponse | null> = this.userSubject.asObservable();

  public signOut(): void {
    sessionStorage.clear();
    this.tokenSubject.next(undefined);
    this.userSubject.next(null);
  }

  public saveToken(token: string): void {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.setItem(TOKEN_KEY, token);
    this.tokenSubject.next(token);
  }

  public saveUser(user: SignInResponse): void {
    sessionStorage.removeItem(USER_KEY);
    sessionStorage.setItem(USER_KEY, JSON.stringify(user));
    this.userSubject.next(user);
  }

  public getUser(): SignInResponse | null {
    return this.userSubject.getValue();
  }

  public getToken(): string {
    return sessionStorage.getItem(TOKEN_KEY);
  }
}

import { Component, OnDestroy, OnInit } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { FormBuilder, FormGroup, FormsModule, ReactiveFormsModule, Validators } from '@angular/forms';
import { DatePipe, CommonModule } from '@angular/common';
import { MatTableModule } from '@angular/material/table';
import { MatPaginatorModule, PageEvent } from '@angular/material/paginator';
import { MatSortModule, Sort, SortDirection } from '@angular/material/sort';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatIconModule } from '@angular/material/icon';
import { MatButtonModule } from '@angular/material/button';
import { MatSelectModule } from '@angular/material/select';
import { Subscription } from 'rxjs';
import { debounceTime, distinctUntilChanged, map } from 'rxjs/operators';
import { SERVER_URL } from 'src/app/models/server-api/server-api';
import { TokenStorageService } from 'src/app/services/token-storage/token-storage.service';

interface UserPage {
  users: any[];
  total: number;
  page: number;
  pageSize: number;
}

@Component({
  selector: 'app-user-management',
  templateUrl: './user-management.component.html',
  styleUrls: ['./user-management.component.css'],
  standalone: true,
  imports: [
    CommonModule,
    DatePipe,
    FormsModule,
    ReactiveFormsModule,
    MatTableModule,
    MatPaginatorModule,
    MatSortModule,
    MatFormFieldModule,
    MatInputModule,
    MatIconModule,
    MatButtonModule,
    MatSelectModule
  ]
})
export class UserManagementComponent implements OnInit, OnDestroy {
  users: any[] = [];
  totalUsers = 0;
  pageIndex = 0;
  pageSize = 10;
  sortField = 'email';
  sortDirection: SortDirection = 'asc';
  loadingUsers = false;
  listError = '';
  private search = '';
  private pageRequest?: Subscription;
  private searchChanges?: Subscription;
  private readonly drafts = new Map<string, Record<string, number | string>>();

  displayedColumns: string[] = [
    'email',
    'university',
    'simulationsRun',
    'maxSimulations',
    'totalRuntime',
    'maxRuntime',
    'resetPeriod',
    'lastReset',
    'role',
    'actions'
  ];
  searchForm: FormGroup;
  createForm: FormGroup;
  creatingUser = false;
  createPanelOpen = false;

  constructor(private http: HttpClient, private fb: FormBuilder, private tokenStorage: TokenStorageService) {
    this.searchForm = this.fb.group({ search: [''] });
    this.createForm = this.fb.group({
      email: ['', [Validators.required, Validators.email]],
      password: ['', [Validators.required, Validators.minLength(6)]],
      role: ['user', Validators.required]
    });
  }

  ngOnInit(): void {
    this.searchChanges = this.searchForm.get('search')?.valueChanges.pipe(
      map(value => (value || '').trim()),
      debounceTime(250),
      distinctUntilChanged()
    ).subscribe(value => {
      if (value === this.search) return;
      this.search = value;
      this.pageIndex = 0;
      this.fetchUsers();
    });
    this.fetchUsers();
  }

  ngOnDestroy(): void {
    this.pageRequest?.unsubscribe();
    this.searchChanges?.unsubscribe();
  }

  onPage(event: PageEvent): void {
    this.pageIndex = event.pageSize === this.pageSize ? event.pageIndex : 0;
    this.pageSize = event.pageSize;
    this.fetchUsers();
  }

  onSort(sort: Sort): void {
    this.sortField = sort.active;
    this.sortDirection = sort.direction;
    this.pageIndex = 0;
    this.fetchUsers();
  }

  fetchUsers(): void {
    this.pageRequest?.unsubscribe();
    this.loadingUsers = true;
    this.listError = '';
    const params = new HttpParams()
      .set('page', String(this.pageIndex + 1))
      .set('pageSize', String(this.pageSize))
      .set('search', this.search)
      .set('sort', this.sortField)
      .set('direction', this.sortDirection || 'asc');

    this.pageRequest = this.http.get<UserPage>(`${SERVER_URL}user`, { params }).subscribe({
      next: (response) => {
        this.users = response.users.map(user => ({ ...user, ...this.drafts.get(user._id) }));
        this.totalUsers = response.total;
        this.pageIndex = response.page - 1;
        this.loadingUsers = false;
      },
      error: (err) => {
        this.users = [];
        this.totalUsers = 0;
        this.loadingUsers = false;
        this.listError = err.status === 403 ? 'Admin privileges are required.' : 'Failed to load users.';
      }
    });
  }

  editUser(user: any, field: string, value: number | string): void {
    user[field] = value;
    this.drafts.set(user._id, { ...this.drafts.get(user._id), [field]: value });
  }

  saveUser(user: any): void {
    const payload: any = {
      simulationsRun: user.simulationsRun,
      maxSimulations: user.maxSimulations,
      totalRuntime: user.totalRuntime,
      maxRuntime: user.maxRuntime,
      resetPeriod: user.resetPeriod,
      role: user.role
    };
    const draft = this.drafts.get(user._id);
    this.http.put(`${SERVER_URL}user/${user._id}`, payload).subscribe(
      () => {
        if (this.drafts.get(user._id) === draft) this.drafts.delete(user._id);
        this.fetchUsers();
      }, err => {
        console.error('Failed to update user', err);
      }
    );
  }

  isCurrentUser(user: any): boolean {
    const me = this.tokenStorage.getUser();
    if (!me?.id) {
      return false;
    }
    const uid = user._id != null ? String(user._id) : '';
    return uid === String(me.id);
  }

  confirmDeleteUser(user: any): void {
    const label = user.email ? String(user.email) : 'this user';
    if (!confirm(`Delete ${label}? This cannot be undone.`)) {
      return;
    }
    this.http.delete(`${SERVER_URL}user/${user._id}`).subscribe({
      next: () => {
        this.drafts.delete(user._id);
        this.fetchUsers();
      },
      error: (err) => {
        const msg =
          (err.error && err.error.message) || err.message || 'Failed to delete user';
        alert(msg);
      }
    });
  }

  toggleCreatePanel(): void {
    this.createPanelOpen = !this.createPanelOpen;
    if (!this.createPanelOpen) {
      this.resetCreateForm();
    }
  }

  createUser(): void {
    if (this.createForm.invalid || this.creatingUser) {
      this.createForm.markAllAsTouched();
      return;
    }

    const formValue = this.createForm.value;
    const payload = {
      email: String(formValue.email).trim().toLowerCase(),
      password: String(formValue.password),
      role: formValue.role === 'admin' ? 'admin' : 'user'
    };

    this.creatingUser = true;
    this.http.post(`${SERVER_URL}user`, payload).subscribe({
      next: () => {
        this.creatingUser = false;
        this.createPanelOpen = false;
        this.resetCreateForm();
        this.fetchUsers();
      },
      error: (err) => {
        this.creatingUser = false;
        const msg = (err.error && err.error.message) || err.message || 'Failed to create user';
        alert(msg);
      }
    });
  }

  resetCreateForm(): void {
    this.createForm.reset({
      email: '',
      password: '',
      role: 'user'
    });
  }

}

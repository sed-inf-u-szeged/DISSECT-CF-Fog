import { NgModule } from '@angular/core';
import { Routes, RouterModule } from '@angular/router';
import { ConfigurationComponent } from './core/configuration/configuration.component';
import { HomeComponent } from './core/home/home/home.component';
import { UserEntranceComponent } from './core/user-entrance/user-entrance.component';
import { AuthGuard } from './guards/auth.guard';
import { AdminGuard } from './guards/admin.guard';
import { UploadConfigurationComponent } from './core/upload-configuration/upload-configuration.component';
import { AdminConfigurationsComponent } from './core/admin-configurations/admin-configurations.component';
import { AlgorithmUploadComponent } from './core/algorithm-upload/algorithm-upload.component';
import { CustomAlgorithmsComponent } from './core/custom-algorithms/custom-algorithms.component';
import { UserManagementComponent } from './core/user-management/user-management.component';
import { EmailSettingsComponent } from './core/email-settings/email-settings.component';
import { JobsHubComponent } from './core/jobs-hub/jobs-hub.component';
import { JobLogsRedirectComponent } from './core/jobs-hub/job-logs-redirect.component';

const routes: Routes = [
  { path: '', component: HomeComponent, canActivate: [AuthGuard] },
  { path: 'login', component: UserEntranceComponent },
  { path: 'register', component: UserEntranceComponent },
  { path: 'home', component: HomeComponent, canActivate: [AuthGuard] },
  { path: 'configure', component: ConfigurationComponent, canActivate: [AuthGuard] },
  { path: 'user-configurations', component: JobsHubComponent, canActivate: [AuthGuard] },
  { path: 'job-logs', component: JobLogsRedirectComponent, canActivate: [AuthGuard, AdminGuard] },
  { path: 'upload-configuration', component: UploadConfigurationComponent, canActivate: [AuthGuard, AdminGuard] },
  { path: 'admin-configurations', component: AdminConfigurationsComponent, canActivate: [AuthGuard] },
  { path: 'algorithm-upload', component: AlgorithmUploadComponent, canActivate: [AuthGuard] },
  { path: 'custom-algorithm', component: CustomAlgorithmsComponent, canActivate: [AuthGuard] },
  { path: 'manage-users', component: UserManagementComponent, canActivate: [AuthGuard, AdminGuard] },
  { path: 'email-settings', component: EmailSettingsComponent, canActivate: [AuthGuard, AdminGuard] },
];

@NgModule({
  imports: [RouterModule.forRoot(routes, {})],
  exports: [RouterModule]
})
export class AppRoutingModule {}

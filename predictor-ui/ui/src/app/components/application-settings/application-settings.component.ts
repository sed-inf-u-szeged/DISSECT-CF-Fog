import {CommonModule} from '@angular/common';
import {Component,ElementRef,ViewChild} from '@angular/core';
import {FormsModule} from '@angular/forms';
import {pythonPreference,savePythonPreference} from '../../shared/app-preferences';

@Component({selector:'app-application-settings',standalone:true,imports:[CommonModule,FormsModule],
  templateUrl:'./application-settings.component.html',styleUrls:['./application-settings.component.scss']})
export class ApplicationSettingsComponent {
  @ViewChild('settings') settings?:ElementRef<HTMLDialogElement>;
  python='';error='';
  open():void {this.python=pythonPreference();this.error='';this.settings?.nativeElement.showModal();}
  close():void {this.settings?.nativeElement.close();}
  save():void {
    try{savePythonPreference(this.python);this.close();}catch{this.error='Could not save settings on this computer. Check local storage access and try again.';}
  }
}

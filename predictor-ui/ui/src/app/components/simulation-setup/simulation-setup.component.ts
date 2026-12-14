import {CommonModule} from '@angular/common';
import {Component,EventEmitter,Input,Output} from '@angular/core';
import {FormsModule} from '@angular/forms';
import {MobilityRunConfig} from '../../shared/MobilityJob';
import {SimulationSetup} from '../../shared/simulation-setup';
import {SimulationRoutePreviewComponent} from '../simulation-route-preview/simulation-route-preview.component';

@Component({selector:'app-simulation-setup',standalone:true,imports:[CommonModule,FormsModule,SimulationRoutePreviewComponent],
  templateUrl:'./simulation-setup.component.html',styleUrls:['./simulation-setup.component.scss','./simulation-route.scss','./simulation-workload.scss','./simulation-geographic.scss']})
export class SimulationSetupComponent extends SimulationSetup {
  constructor(){super();this.routeSource='geographic';}
  get sharedPreference():string {return this.controlMobilityModel===this.controlLoadModel?this.controlMobilityModel:'custom';}
  setSharedPreference(value:string):void {
    if(value==='custom')return;
    if(value!=='auto' && !this.selectedLoadModels.includes(value as any))return;
    this.controlMobilityModel=value as typeof this.controlMobilityModel;
    this.controlLoadModel=value as typeof this.controlLoadModel;
  }
  @Input() busy=false;
  @Output() launch=new EventEmitter<MobilityRunConfig>();
  trackRow(_index:number,row:{id:number}):number{return row.id;}
  submit():void {if(!this.busy&&!this.issues.length)this.launch.emit(this.buildConfig(true));}
}

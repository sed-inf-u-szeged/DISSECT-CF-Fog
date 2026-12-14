import {Component, Input} from '@angular/core';
import {CommonModule} from '@angular/common';
import {MobilityLearningRun, MobilityComparisonRun, ComparisonMethod} from '../../shared/MobilityRun';
import {MobilityLiveEvent} from '../../shared/MobilityJob';
import {lifecycleAt, stateLabel} from '../../shared/mobility-display';

@Component({selector:'app-mobility-readiness',standalone:true,imports:[CommonModule],
  template:`<section class="models" aria-label="Position model status"><div class="heading"><strong>Mobility prediction service</strong><span>Service model: <b>{{owner}}{{servingVersion ? ' '+servingVersion : ''}}</b><span *ngIf="candidate"> · Candidate: LSTM {{candidate}}</span></span></div>
    <div class="table-wrap"><table><thead><tr><th>Model</th><th>Role</th><th>Status</th><th>Progress</th></tr></thead><tbody><tr *ngFor="let c of cards"><td>{{c.model}}</td><td>{{c.model==='LSTM'?(owner==='LSTM'?(candidate?'Serving + candidate':'Serving'):(candidate?'Candidate':'Not serving')):'Comparison only'}}</td><td>{{ended && ['Evaluating','Collecting history'].includes(c.state)?'Run ended · evaluation incomplete':c.state}}</td><td><ng-container *ngIf="c.maximum; else ready"><span>{{c.value===null?'In progress':c.value+' / '+c.maximum}}{{c.state==='Evaluating'?' targets':''}}</span><progress [max]="c.maximum" [attr.value]="c.value" [attr.aria-label]="c.model+' '+c.state"></progress></ng-container><ng-template #ready>—</ng-template></td></tr></tbody></table></div>
    <details><summary>Model preparation details</summary><p>This is the recorded mobility prediction service. Resource control shows the models independently selected for capacity decisions.</p><p>Position baselines need no training. HoldPosition uses one observation; ConstantVelocity uses two. Scores require the real position at the 60-second target.</p><p *ngFor="let c of cards"><b>{{c.model}}:</b> {{c.note}}</p><p *ngIf="ended">No further samples are collected after movement ends. An incomplete candidate evaluation is retained in the results.</p></details>
  </section>`,
  styles:[`:host{display:block;margin-top:18px}.models{padding:18px 20px;background:#27282d;border:1px solid #40434a;border-radius:8px}.heading{display:flex;gap:16px;justify-content:space-between;flex-wrap:wrap}.heading>strong{color:#ffd174;font-size:16px}.heading span{font-size:13px;color:#c7d0de}.table-wrap{overflow:auto}table{width:100%;border-collapse:collapse;font-size:13px;margin-top:14px}th,td{text-align:left;padding:10px;border-bottom:1px solid #ffffff12}th{color:#b8c5da;font-weight:500}td{color:#e5e7eb}td:last-child{width:30%;min-width:130px}progress{display:block;width:100%;height:6px;accent-color:#ffd174;margin-top:6px}details{margin-top:14px;font-size:13px;color:#b8c5da;line-height:1.6}summary{cursor:pointer}summary:focus-visible{outline:2px solid #ffd174}`]})
export class MobilityReadinessComponent {
  @Input() learning?:MobilityLearningRun;
  @Input() comparison?:MobilityComparisonRun;
  @Input() time=0;
  @Input() live?:MobilityLiveEvent['lifecycle'];
  @Input() sampleCount=0;
  @Input() ended=false;
  get owner():string {return this.learning?lifecycleAt(this.learning,this.time).owner:this.live?.serving??'HoldPosition';}
  get servingVersion():string {
    if(this.learning)return lifecycleAt(this.learning,this.time).servingVersion;
    return this.live?.serving_version ?? (this.owner==='LSTM' && this.live?.state==='ACTIVE' ? this.live.candidate : '');
  }
  get candidate():string {
    const status=this.learning?lifecycleAt(this.learning,this.time):undefined;
    const state=status?.state ?? this.live?.state ?? '';
    const version=status?.version ?? this.live?.candidate ?? '';
    return ['TRAINING','EVALUATING','READY'].includes(state) && version!==this.servingVersion ? version : '';
  }
  @Input() methods:ComparisonMethod[]=[];
  get cards():{model:string;state:string;note:string;maximum:number;value:number|null}[] {
    const samples=this.learning?.samples.filter(s=>s.time_ms<=this.time).length ?? this.live?.observations ?? this.sampleCount;
    const control=this.learning?.events.filter(e=>e.event==='CONTROL' && e.sim_time_ms<=this.time).at(-1);
    const required=control?.window_size ?? this.live?.required_windows ?? 32;
    const available=control?.available_windows ?? this.live?.available_windows ?? Math.max(0,samples-9);
    const status=this.learning ? lifecycleAt(this.learning,this.time) : undefined;
    const state=status?.state ?? this.live?.state ?? 'WARMUP';
    const version=status?.version ?? this.live?.candidate ?? '';
    const matched=status?.matched ?? this.live?.matched ?? 0;
    const names=['LSTM',...(this.comparison?.methods ?? this.methods)];
    return names.map(model=>{
      const fitted=model==='LSTM' ? !!version : this.learning
        ? !!this.comparison?.versions.some(v=>v.model===model && v.training_cutoff_sim_ms<=this.time) : !!version;
      if(state==='TRAINING' && model==='IMM/Kalman') return {model,state:'Preparing',note:'Fixed parameters; waiting for the shared history snapshot.',maximum:0,value:0};
      if(state==='TRAINING') return {model,state:'Training',note:'Fitting the observed training snapshot. Wall-clock progress is not recorded as a percentage.',maximum:1,value:null};
      if(!fitted) return {model,state:'Collecting history',note:`${samples} / ${required+9} observations · ${Math.min(available,required)} / ${required} training windows ready.`,maximum:required,value:Math.min(available,required)};
      if(model!=='LSTM') return {model,state:'Shadow comparison',note:model==='IMM/Kalman'?'Fixed parameters; forecasts use the shared observation history.':'Trained on the shared snapshot. Errors appear when real target positions arrive.',maximum:0,value:0};
      if(state==='EVALUATING') return {model,state:'Evaluating',note:`${Math.min(64,matched)} / 64 real targets observed. Candidate forecasts and errors are already visible.`,maximum:64,value:Math.min(64,matched)};
      return {model,state:stateLabel(state),note:['FAILED','DEGRADED'].includes(state)?(this.ended?'Run ended. No further training is scheduled; earlier candidate errors remain visible.':'Waiting for the scheduled retraining. Baselines continue; earlier candidate errors remain visible.'):'Training and initial evaluation complete. Later real targets continue to be monitored.',maximum:0,value:0};
    });
  }
}

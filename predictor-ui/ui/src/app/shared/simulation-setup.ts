import {MobilityRunConfig} from './MobilityJob';
import {GeographicDraft,GeographicWaypoint,geographicDistance,pointCoverage,ROUTE_REGION,validGeographicPoint} from './geographic-route';
import {allCityRadius,assessMovementRange,REGIONAL_RADIUS_MAX_M} from './city-movement-range';

/** The published city scenario, using the simulator's CityTopology coordinates. */
export const FOG_CITIES = [
  {id:'Sopron_fog2',name:'Sopron',lat:47.7,lon:16.6},
  {id:'Szombathely_fog2',name:'Szombathely',lat:47.2,lon:16.6},
  {id:'Gyor_fog1',name:'Győr',lat:47.6,lon:17.6},
  {id:'Szeged_fog2',name:'Szeged',lat:46.2,lon:20.1},
  {id:'Pecs_fog2',name:'Pécs',lat:46.0,lon:18.2},
  {id:'Kecskemet_fog1',name:'Kecskemét',lat:46.8,lon:19.7},
  {id:'Miskolc_fog2',name:'Miskolc',lat:48.1,lon:20.7},
  {id:'Debrecen_fog2',name:'Debrecen',lat:47.5,lon:21.6},
  {id:'Gyongyos_fog1',name:'Gyöngyös',lat:47.7,lon:19.9}
] as const;
export type RouteEnd = 'stop'|'return'|'repeat';
export interface Waypoint {id:number;east:number|null;north:number|null;}
export interface CityStop {id:number;city:string;}
export interface SetupIssue {field:string;message:string;}
export interface RoutePoint {x:number;y:number;label:string;}

export function closedRoute<T>(points:T[], end:RouteEnd, equal:(a:T,b:T)=>boolean):T[] {
  const result=points.slice();
  if(end!=='stop' && result.length>1 && !equal(result[0],result[result.length-1])) result.push(result[0]);
  return result;
}
export function cityDistance(a:typeof FOG_CITIES[number],b:typeof FOG_CITIES[number]):number {
  const r=Math.PI/180, dlat=(b.lat-a.lat)*r, dlon=(b.lon-a.lon)*r;
  return 6378137*2*Math.atan2(Math.sqrt(Math.sin(dlat/2)**2+Math.cos(a.lat*r)*Math.cos(b.lat*r)*Math.sin(dlon/2)**2),
    Math.sqrt(1-(Math.sin(dlat/2)**2+Math.cos(a.lat*r)*Math.cos(b.lat*r)*Math.sin(dlon/2)**2)));
}
export function routePreview(points:RoutePoint[]):RoutePoint[] {
  if(points.length<2 || points.some(p=>!Number.isFinite(p.x)||!Number.isFinite(p.y)))return [];
  const xs=points.map(p=>p.x),ys=points.map(p=>p.y),minX=Math.min(...xs),maxX=Math.max(...xs),minY=Math.min(...ys),maxY=Math.max(...ys);
  const scale=Math.min(400/Math.max(maxX-minX,1),200/Math.max(maxY-minY,1));
  return points.map(p=>({x:250+(p.x-(minX+maxX)/2)*scale,y:140-(p.y-(minY+maxY)/2)*scale,label:p.label}));
}

/** Editable setup; buildConfig is the sole boundary between form data and a run. */
export class SimulationSetup {
  readonly cities=FOG_CITIES;
  readonly mobilityModels=['IMM/Kalman','TCN','GRU','PatchTST'] as const;
  readonly loadModels=['LSTM','TCN','GRU','PatchTST'] as const;
  strategy:''|'random-walk'|'random-city'|'nomadic'='random-city';
  automaticSeed=true;
  citySpeedMin=20;
  citySpeedMax=27.78;
  movementStyle:NonNullable<MobilityRunConfig['movementStyle']>='balanced';
  readonly movementStyles=[
    {id:'smooth',name:'Smooth',description:'Gentle bends and gradual speed changes. Devices keep a steady course toward a random city.'},
    {id:'balanced',name:'Balanced',description:'Moderate wandering and speed changes while retaining the destination. Default for mixed movement.'},
    {id:'varied',name:'Varied',description:'Larger, more frequent direction and speed changes. Devices still make progress toward the selected city.'}
  ] as const;
  routeSource:'coordinates'|'cities'|'geographic'='coordinates';
  readonly routeRegion=ROUTE_REGION;
  referenceCity='Sopron_fog2';
  geographicStart:GeographicDraft={lat:47.7,lon:16.6};
  geographicWaypoints:GeographicWaypoint[]=[{id:100,lat:47.65,lon:16.7}];
  geographicCount:number|null=1;
  routeEnd:RouteEnd='stop';
  cityStart='Sopron_fog2';
  private nextId=101;
  waypoints:Waypoint[]=[{id:1,east:1600,north:0},{id:2,east:1600,north:600}];
  cityStops:CityStop[]=[{id:0,city:'Szombathely_fog2'}];
  waypointCount:number|null=2;
  cityStopCount:number|null=1;
  pendingRemoval?:{kind:'coordinates'|'cities'|'geographic';indexes:number[]};
  modelEnabled={'IMM/Kalman':true,XGBoost:false,TCN:false,GRU:false,PatchTST:false};
  controlMobilityModel:NonNullable<MobilityRunConfig['controlMobilityModel']>='auto';
  controlLoadModel:NonNullable<MobilityRunConfig['controlLoadModel']>='auto';
  loadModelEnabled={LSTM:true,TCN:false,GRU:false,PatchTST:false};
  loadProfile:'debug'|'candidate'|'observe'='candidate';
  config:MobilityRunConfig={infrastructure:'hungary-cities',cityPlacement:'distributed',cityCoverageKm:30,movementRangeMode:'all-cities',
    strategy:'random-walk',devices:9,minutes:480,drainMinutes:1440,seed:42,workers:1,workerThreads:1,
    brokerPolicy:'reactive',capacityControl:true,cityTrip:'local',deviceWorkload:'constant',latitude:47.73,longitude:18.27,
    speedMin:2,speedMax:6,radius:800,speed:4.1,waypoints:[],repeatRoute:false};
  get movementRadiusMax():number {return this.config.infrastructure==='hungary-cities'?REGIONAL_RADIUS_MAX_M:10000;}
  get automaticMovementRange():boolean {return this.config.movementRangeMode==='all-cities';}
  get effectiveMovementRadius():number|null {return this.automaticMovementRange?
    allCityRadius(this.cities,this.config.cityPlacement,this.config.devices):this.config.radius;}
  get movementRangeAssessment(){return this.config.infrastructure==='hungary-cities'&&this.effectiveMovementRadius!==null?
    assessMovementRange(this.cities,this.config.cityPlacement,this.config.devices,this.effectiveMovementRadius,
      this.config.cityCoverageKm!,this.config.speedMax,this.config.minutes):null;}
  countRange(min:number,max:number):string {return min===max?String(min):`${min}–${max}`;}
  get radiusSpeedLimit():number|null {
    const speed=this.config.speedMax;
    return typeof speed==='number' && Number.isFinite(speed) && speed>=0 && speed<=50 ? speed*60 : null;
  }
  get usingCities():boolean {return this.strategy==='nomadic'&&this.routeSource==='cities';}
  get usingGeographic():boolean {return this.strategy==='nomadic'&&this.routeSource==='geographic';}
  get referenceNode(){return this.cities.find(c=>c.id===this.referenceCity)??this.cities[0];}
  coverageAt(p:GeographicDraft):string {return pointCoverage(p,this.cities,this.config.cityCoverageKm);}
  useReference(p:GeographicDraft):void {p.lat=this.referenceNode.lat;p.lon=this.referenceNode.lon;}
  get geographicRoute():number[][] {
    return closedRoute([this.geographicStart,...this.geographicWaypoints].map(p=>[p.lat!,p.lon!]),this.routeEnd,
      (a,b)=>a[0]===b[0]&&a[1]===b[1]);
  }
  get workloadPattern():'constant'|'periodic' {return this.config.deviceWorkload==='constant'?'constant':'periodic';}
  set workloadPattern(value:'constant'|'periodic') {this.config.deviceWorkload=value==='constant'?'constant':this.noisyWorkload?'periodic-noisy':'periodic-burst';}
  private noisyWorkload=false;
  get workloadVariation():boolean {return this.config.deviceWorkload==='periodic-noisy';}
  set workloadVariation(value:boolean) {this.noisyWorkload=value;this.config.deviceWorkload=value?'periodic-noisy':'periodic-burst';}
  get selectedLoadModels() {return this.loadModels.filter(m=>this.loadModelEnabled[m]);}
  get selectedMobilityModels() {return this.mobilityModels.filter(m=>m==='IMM/Kalman'?this.modelEnabled[m]:this.loadModelEnabled[m]);}
  get mobilityControlChoices(){return ['auto','HoldPosition','ConstantVelocity',...(this.modelEnabled['IMM/Kalman']?['IMM/Kalman']:[]),'LSTM',...this.selectedLoadModels.filter(m=>m!=='LSTM')];}
  get loadControlChoices(){return ['auto','LR','ARIMA','SeasonalNaive32',...this.selectedLoadModels];}
  cityName(id:string):string {return this.cities.find(c=>c.id===id)?.name??id;}
  get startLabel():string {return this.strategy==='random-city'?'Random positions inside and outside fog coverage':this.usingGeographic?'Custom coordinates':this.usingCities?this.cityName(this.cityStart):this.config.cityPlacement==='distributed'?'Across nine fog cities':this.cityName(this.config.cityPlacement!);}
  get endLabel():string {return {stop:'Stop at final waypoint',return:'Return to start, then stop',repeat:'Loop until movement ends'}[this.routeEnd];}
  get cityRoute():string[] {return closedRoute([this.cityStart,...this.cityStops.map(p=>p.city)],this.routeEnd,(a,b)=>a===b);}
  get coordinateRoute():number[][] {return closedRoute([[0,0],...this.waypoints.map(p=>[p.east!,p.north!])],this.routeEnd,(a,b)=>a[0]===b[0]&&a[1]===b[1]);}
  get autoReturn():boolean {
    if(this.usingGeographic){const last=this.geographicWaypoints.at(-1);return this.routeEnd!=='stop'&&
      (last?.lat!==this.geographicStart.lat||last?.lon!==this.geographicStart.lon);}
    return this.routeEnd!=='stop' && (this.usingCities?this.cityStops.at(-1)?.city!==this.cityStart:
      !(this.waypoints.at(-1)?.east===0&&this.waypoints.at(-1)?.north===0));
  }
  resize(kind:'coordinates'|'cities'|'geographic',count:number|null):void {
    if(kind==='geographic')this.geographicCount=count;else if(kind==='coordinates')this.waypointCount=count;else this.cityStopCount=count;
    if(!Number.isInteger(count)||count!<1||count!>98)return;
    const rows=kind==='geographic'?this.geographicWaypoints:kind==='coordinates'?this.waypoints:this.cityStops;
    if(count!<rows.length){this.pendingRemoval={kind,indexes:Array.from({length:rows.length-count!},(_,i)=>count!+i)};return;}
    this.pendingRemoval=undefined;
    while(rows.length<count!) {
      if(kind==='geographic')this.geographicWaypoints.push({id:this.nextId++,lat:null,lon:null});
      else if(kind==='coordinates')this.waypoints.push({id:this.nextId++,east:null,north:null});
      else this.cityStops.push({id:this.nextId++,city:''});
    }
  }
  requestRemove(kind:'coordinates'|'cities'|'geographic',index:number):void {
    const rows=kind==='geographic'?this.geographicWaypoints:kind==='coordinates'?this.waypoints:this.cityStops;
    if(rows.length>1)this.pendingRemoval={kind,indexes:[index]};
  }
  resolveRemoval(remove:boolean):void {
    const pending=this.pendingRemoval;
    if(pending&&remove) {
      if(pending.kind==='geographic')this.geographicWaypoints=this.geographicWaypoints.filter((_,i)=>!pending.indexes.includes(i));
      else if(pending.kind==='coordinates')this.waypoints=this.waypoints.filter((_,i)=>!pending.indexes.includes(i));
      else this.cityStops=this.cityStops.filter((_,i)=>!pending.indexes.includes(i));
    }
    this.waypointCount=this.waypoints.length;this.cityStopCount=this.cityStops.length;this.geographicCount=this.geographicWaypoints.length;this.pendingRemoval=undefined;
  }
  move(kind:'coordinates'|'cities'|'geographic',index:number,delta:number):void {
    const rows=kind==='geographic'?this.geographicWaypoints:kind==='coordinates'?this.waypoints:this.cityStops, other=index+delta;
    if(other<0||other>=rows.length||this.pendingRemoval)return;
    [rows[index],rows[other]]=[rows[other],rows[index]];
  }
  get issues():SetupIssue[] {
    const errors:SetupIssue[]=[];
    const add=(field:string,message:string)=>errors.push({field,message});
    const range=(field:string,value:unknown,min:number,max:number,integer=false)=>{
      if(typeof value!=='number'||!Number.isFinite(value)||value<min||value>max||(integer&&!Number.isInteger(value)))add(field,`${field} must be ${min}–${max}${integer?' (whole numbers)':''}.`);
    };
    if(!['random-city','random-walk','nomadic'].includes(this.strategy))add('Movement','Choose a movement strategy.');
    if(this.config.capacityControl!==undefined && typeof this.config.capacityControl!=='boolean')add('Node control','Choose whether to enable predictive node capacity control.');
    range('Devices',this.config.devices,1,100,true);range('Movement duration',this.config.minutes,104,1440,true);
    range('Fog access radius',this.config.cityCoverageKm,1,100,true);
    range('Workers',this.config.workers,1,this.config.devices,true);
    if(![1,2,4].includes(this.config.workers!))add('Workers','Choose 1, 2 or 4 prediction workers.');
    range('Threads',this.config.workerThreads,1,8,true);if(!this.automaticSeed)range('Seed',this.config.seed,0,2147483647,true);
    range('Drain allowance',this.config.drainMinutes,1,1440,true);
    if(this.strategy!=='random-city'&&!this.usingGeographic&&!this.usingCities && this.config.cityPlacement!=='distributed'&&!this.cities.some(c=>c.id===this.config.cityPlacement))add('Starting city','Choose a starting city.');
    if(this.strategy==='random-city') {
      range('Minimum speed',this.citySpeedMin,.1,50);range('Maximum speed',this.citySpeedMax,this.citySpeedMin,50);
      if(!this.movementStyles.some(s=>s.id===this.movementStyle))add('Movement style','Choose Smooth, Balanced or Varied.');
    }
    if(this.strategy==='random-walk') {
      if(this.config.movementRangeMode!==undefined&&!['all-cities','custom'].includes(this.config.movementRangeMode))
        add('Movement area','Choose automatic or custom movement radius.');
      if(this.automaticMovementRange&&this.config.infrastructure!=='hungary-cities')
        add('Movement area','Automatic all-city radius requires the Hungary city network.');
      const radius=this.effectiveMovementRadius;
      range('Minimum speed',this.config.speedMin,0,50);range('Maximum speed',this.config.speedMax,this.config.speedMin,50);range('Movement radius',radius,1,this.movementRadiusMax);
      if(radius!==null&&radius<=this.config.speedMax*60)add('Movement radius','Movement radius must exceed maximum speed × 60 seconds.');
    }
    if(this.strategy==='nomadic') {
      range('Route speed',this.config.speed,.1,50);
      if(this.usingGeographic){
        range('Waypoint count',this.geographicCount,1,98,true);
        if(this.geographicCount!==this.geographicWaypoints.length)add('Waypoint count','Apply or cancel the pending count change.');
        [this.geographicStart,...this.geographicWaypoints].forEach((p,i)=>{
          const label=i===0?'Start':`Point ${i}`;
          range(label+' latitude',p.lat,ROUTE_REGION.minLat,ROUTE_REGION.maxLat);
          range(label+' longitude',p.lon,ROUTE_REGION.minLon,ROUTE_REGION.maxLon);
        });
        if([this.geographicStart,...this.geographicWaypoints].every(validGeographicPoint)){
          const points=this.geographicRoute.map(p=>({lat:p[0],lon:p[1]}));let length=0;
          for(let i=1;i<points.length;i++){const d=geographicDistance(points[i-1],points[i]);length+=d;
            if(d<1)add(`Point ${i}`,'Adjacent waypoints must be at least 1 m apart.');}
          if(length<100)add('Route','Route length must be at least 100 m.');
        }
      }else if(this.usingCities){
        range('City stop count',this.cityStopCount,1,98,true);
        if(this.cityStops.length!==this.cityStopCount)add('City stop count','Apply or cancel the pending count change.');
        const cities=this.cityRoute;
        cities.forEach((id,i)=>{if(!this.cities.some(c=>c.id===id))add(i===0?'Start city':`City ${i}`,'Choose a city for each stop.');
          if(i>0&&id&&cities[i-1]===id)add(`City ${i}`,'Consecutive stops must be different cities.');});
      }else{
        range('Waypoint count',this.waypointCount,1,98,true);
        if(this.waypoints.length!==this.waypointCount)add('Waypoint count','Apply or cancel the pending count change.');
        this.waypoints.forEach((p,i)=>{range(`Point ${i+1} east`,p.east,-10000,10000);range(`Point ${i+1} north`,p.north,-10000,10000);});
        if(this.waypoints.every(p=>p.east!==null&&p.north!==null&&Number.isFinite(p.east)&&Number.isFinite(p.north))) {
          const pts=this.coordinateRoute;let length=0;
          for(let i=1;i<pts.length;i++){const d=Math.hypot(pts[i][0]-pts[i-1][0],pts[i][1]-pts[i-1][1]);length+=d;
            if(d<1)add(`Point ${i}`,'Adjacent waypoints must be at least 1 m apart.');}
          if(length<100)add('Route','Route length must be at least 100 m.');
        }
      }
    }
    if(this.config.capacityControl && !this.mobilityControlChoices.includes(this.controlMobilityModel))add('Mobility model','Enable the preferred model or choose Automatic.');
    if(this.config.capacityControl && !this.loadControlChoices.includes(this.controlLoadModel))add('Workload model','Enable the preferred model or choose Automatic.');
    if(this.pendingRemoval)add('Waypoints','Confirm or cancel the pending removal.');
    return errors;
  }
  fieldError(field:string):string {return this.issues.find(i=>i.field===field)?.message??'';}
  get routePoints():RoutePoint[] {
    if(this.usingGeographic){
      if(![this.geographicStart,...this.geographicWaypoints].every(validGeographicPoint))return [];
      const start=this.geographicStart;return this.geographicRoute.map((p,i)=>({x:(p[1]-start.lon!)*Math.cos(start.lat!*Math.PI/180)*111319.49,
        y:(p[0]-start.lat!)*111319.49,label:i===0?'Start':String(i)}));
    }
    if(this.usingCities){
      const cities=this.cityRoute.map(id=>this.cities.find(c=>c.id===id));
      if(cities.some(c=>!c))return [];
      const origin=cities[0]!;return cities.map((c,i)=>({x:(c!.lon-origin.lon)*Math.cos(origin.lat*Math.PI/180)*111319.49,y:(c!.lat-origin.lat)*111319.49,label:i===0?'Start':String(i)}));
    }
    if(this.waypoints.some(p=>p.east===null||p.north===null))return [];
    return this.coordinateRoute.map((p,i)=>({x:p[0],y:p[1],label:i===0?'Start':String(i)}));
  }
  get preview():RoutePoint[] {return routePreview(this.routePoints);}
  get routeLength():number {
    if(this.usingGeographic){if(![this.geographicStart,...this.geographicWaypoints].every(validGeographicPoint))return 0;
      const pts=this.geographicRoute.map(p=>({lat:p[0],lon:p[1]}));return pts.slice(1).reduce((sum,p,i)=>sum+geographicDistance(pts[i],p),0);}
    if(this.usingCities){const cities=this.cityRoute.map(id=>this.cities.find(c=>c.id===id));if(cities.some(c=>!c))return 0;
      return cities.slice(1).reduce((sum,c,i)=>sum+cityDistance(cities[i]!,c!),0);}
    const pts=this.routePoints;return pts.slice(1).reduce((sum,p,i)=>sum+Math.hypot(p.x-pts[i].x,p.y-pts[i].y),0);
  }
  get tripMinutes():number {return this.routeLength/this.config.speed/60;}
  buildConfig(generateSeed=false):MobilityRunConfig {
    const errors=this.issues;if(errors.length)throw Error(errors[0].message);
    const config:MobilityRunConfig={...this.config,infrastructure:'hungary-cities',strategy:this.strategy as MobilityRunConfig['strategy'],
      cityTrip:'local',models:this.selectedMobilityModels,loadModels:this.selectedLoadModels,loadProfile:this.loadProfile,loadEpochs:40};
    if(config.capacityControl){config.controlMobilityModel=this.controlMobilityModel;config.controlLoadModel=this.controlLoadModel;}
    else{delete config.controlMobilityModel;delete config.controlLoadModel;}
    if(this.automaticSeed&&generateSeed){
      const seed=new Uint32Array(1);globalThis.crypto.getRandomValues(seed);config.seed=seed[0]&0x7fffffff;
    }
    delete config.movementStyle;
    delete config.cityTripSpeed;delete config.routeCities;delete config.routeCoordinates;
    if(this.strategy==='nomadic'){
      delete config.movementRangeMode;
      config.repeatRoute=this.routeEnd==='repeat';
      if(this.usingGeographic){config.cityPlacement='custom';config.routeCoordinates=this.geographicRoute.map(p=>p.slice());config.waypoints=[];
        config.latitude=this.geographicStart.lat!;config.longitude=this.geographicStart.lon!;
      }else if(this.usingCities){config.cityPlacement=this.cityStart;config.routeCities=this.cityRoute;config.waypoints=[];
        const start=this.cities.find(c=>c.id===this.cityStart)!;config.latitude=start.lat;config.longitude=start.lon;}
      else config.waypoints=this.coordinateRoute.map(p=>p.slice());
    }else if(this.strategy==='random-city'){
      config.cityPlacement='random-area';config.movementStyle=this.movementStyle;
      config.speedMin=this.citySpeedMin;config.speedMax=this.citySpeedMax;
      delete config.movementRangeMode;config.waypoints=[];config.repeatRoute=false;
    }else{config.radius=this.effectiveMovementRadius!;config.waypoints=[];config.repeatRoute=false;}
    return config;
  }
}

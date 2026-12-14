import {SimulationSetup,FOG_CITIES} from './simulation-setup';

describe('Simulation setup contract',()=>{
  let s:SimulationSetup;
  beforeEach(()=>{s=new SimulationSetup();s.strategy='nomadic';});
  it('defaults new scenes to predictive control but retains an explicit native mode',()=>{
    const controlled=s.buildConfig();expect(controlled.capacityControl).toBeTrue();
    expect(controlled.controlMobilityModel).toBe('auto');expect(controlled.controlLoadModel).toBe('auto');
    expect(controlled.minutes).toBe(480);
    s.config.capacityControl=false;const native=s.buildConfig();
    expect(native.controlMobilityModel).toBeUndefined();expect(native.controlLoadModel).toBeUndefined();
    s.config.capacityControl=true;expect(s.buildConfig()).toEqual(controlled);
  });
  it('rejects invalid capacity flags before launch and allows older absent flags',()=>{
    s.config.capacityControl='true' as unknown as boolean;expect(()=>s.buildConfig()).toThrow();
    delete s.config.capacityControl;expect(()=>s.buildConfig()).not.toThrow();
  });
  it('generates start and closing point without adding it to editable count',()=>{
    s.routeEnd='repeat';expect(s.waypointCount).toBe(2);
    expect(s.buildConfig().waypoints).toEqual([[0,0],[1600,0],[1600,600],[0,0]]);
    expect(s.buildConfig().repeatRoute).toBeTrue();
    s.routeEnd='return';expect(s.buildConfig().repeatRoute).toBeFalse();
    s.routeEnd='stop';expect(s.buildConfig().waypoints.length).toBe(3);
  });
  it('does not add a duplicate closing point and never mutates entered coordinates',()=>{
    s.waypoints[1]={id:2,east:0,north:0};s.routeEnd='repeat';
    expect(s.buildConfig().waypoints).toEqual([[0,0],[1600,0],[0,0]]);
    const c=s.buildConfig();c.waypoints[1][0]=9;expect(s.waypoints[0].east).toBe(1600);
  });
  it('preserves data until a reduction is explicitly confirmed',()=>{
    s.resize('coordinates',1);expect(s.waypoints.length).toBe(2);expect(s.issues.length).toBeGreaterThan(0);
    s.resolveRemoval(false);expect(s.waypointCount).toBe(2);expect(s.waypoints[1].north).toBe(600);
    s.resize('coordinates',3);expect(s.waypoints.length).toBe(3);expect(s.waypoints[2].east).toBeNull();
    s.requestRemove('coordinates',1);s.resolveRemoval(true);expect(s.waypoints.length).toBe(2);expect(s.waypoints[1].east).toBeNull();
  });
  it('moves coordinates together and blocks incomplete or duplicate points',()=>{
    s.move('coordinates',1,-1);expect(s.waypoints[0].north).toBe(600);
    s.waypoints[1].north=600;expect(()=>s.buildConfig()).toThrow();
    s.waypoints[1].east=null;expect(s.preview).toEqual([]);expect(()=>s.buildConfig()).toThrow();
    s.waypoints[1].east=Infinity;expect(()=>s.buildConfig()).toThrow();
  });
  it('enforces counts, minimum route length and maximum offsets',()=>{
    for(const n of [0,99,1.5,null]){s.resize('coordinates',n);expect(()=>s.buildConfig()).toThrow();}
    s=new SimulationSetup();s.strategy='nomadic';s.resize('coordinates',1);s.resolveRemoval(true);
    s.waypoints[0].east=10;expect(()=>s.buildConfig()).toThrow();
    s.waypoints[0].east=-10001;expect(()=>s.buildConfig()).toThrow();
    s.waypoints[0].east=-1000;expect(s.issues).toEqual([]);
  });
  it('submits city destinations as an absolute route with a single shared starting city',()=>{
    s.routeSource='cities';s.routeEnd='repeat';s.config.speed=15;
    const c=s.buildConfig();expect(c.cityPlacement).toBe('Sopron_fog2');
    expect(c.routeCities).toEqual(['Sopron_fog2','Szombathely_fog2','Sopron_fog2']);
    expect(c.waypoints).toEqual([]);expect(c.latitude).toBe(47.7);expect(c.speed).toBe(15);
    expect(c.cityTrip).toBe('local');expect(c.cityTripSpeed).toBeUndefined();
    expect(s.tripMinutes).toBeGreaterThan(120);expect(s.preview.length).toBe(3);
  });
  it('rejects unknown and consecutive duplicate city destinations',()=>{
    s.routeSource='cities';s.cityStops[0].city=s.cityStart;expect(()=>s.buildConfig()).toThrow();
    s.cityStops[0].city='Budapest_cloud';expect(()=>s.buildConfig()).toThrow();
  });
  it('keeps coordinate and city drafts independent and clears inactive route payloads',()=>{
    s.routeSource='cities';s.buildConfig();s.routeSource='coordinates';
    expect(s.buildConfig().waypoints[1]).toEqual([1600,0]);expect(s.buildConfig().routeCities).toBeUndefined();
    s.strategy='random-walk';expect(s.buildConfig().routeCities).toBeUndefined();expect(s.buildConfig().waypoints).toEqual([]);
  });
  it('validates worker count, random radius and duration before launch',()=>{
    s.config.movementRangeMode='custom';
    s.strategy='random-walk';s.config.workers=4;s.config.devices=2;expect(()=>s.buildConfig()).toThrow();
    s.config.devices=15;s.config.radius=360;expect(()=>s.buildConfig()).toThrow();
    s.config.radius=800;s.config.minutes=100;expect(()=>s.buildConfig()).toThrow();
    s.config.minutes=480;expect(s.buildConfig().workers).toBe(4);
  });
  it('enables shared neural families for both tasks and preserves distinct baselines',()=>{
    s.loadModelEnabled.GRU=true;s.loadModelEnabled.PatchTST=true;
    expect(s.buildConfig().loadProfile).toBe('candidate');
    expect(s.buildConfig().loadModels).toEqual(['LSTM','GRU','PatchTST']);
    expect(s.buildConfig().models).toEqual(['IMM/Kalman','GRU','PatchTST']);
    s.controlMobilityModel='GRU';s.controlLoadModel='PatchTST';
    expect(s.buildConfig().controlMobilityModel).toBe('GRU');
    expect(s.buildConfig().controlLoadModel).toBe('PatchTST');
    s.loadModelEnabled.GRU=false;expect(()=>s.buildConfig()).toThrow();
    s.controlMobilityModel='ConstantVelocity';expect(()=>s.buildConfig()).not.toThrow();
  });
  it('fits all preview points and keeps east right, north up',()=>{
    s.waypoints[0]={id:1,east:100,north:0};s.waypoints[1]={id:2,east:100,north:100};
    const p=s.preview;expect(p[1].x).toBeGreaterThan(p[0].x);expect(p[2].y).toBeLessThan(p[1].y);
    expect(p.every(x=>x.x>=0&&x.x<=500&&x.y>=0&&x.y<=280)).toBeTrue();
    expect(FOG_CITIES.length).toBe(9);
  });
  it('serializes the separated time pattern and noise controls to the original workload IDs',()=>{
    expect(s.workloadPattern).toBe('constant');expect(s.buildConfig().deviceWorkload).toBe('constant');
    s.workloadPattern='periodic';expect(s.buildConfig().deviceWorkload).toBe('periodic-burst');
    s.workloadVariation=true;expect(s.buildConfig().deviceWorkload).toBe('periodic-noisy');
    s.workloadPattern='constant';expect(s.buildConfig().deviceWorkload).toBe('constant');
    s.workloadPattern='periodic';expect(s.workloadVariation).toBeTrue();
    s.workloadVariation=false;expect(s.buildConfig().deviceWorkload).toBe('periodic-burst');
    expect(s.buildConfig().loadProfile).toBe('candidate');
  });
});

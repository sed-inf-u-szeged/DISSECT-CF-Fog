import {allCityRadius,assessMovementRange,movementOrigins,RangeCity} from './city-movement-range';
import {geographicDistance} from './geographic-route';
import {SimulationSetup,FOG_CITIES} from './simulation-setup';

describe('City movement boundary and time feasibility',()=>{
  const line:RangeCity[]=[{id:'a',name:'A',lat:0,lon:0},{id:'b',name:'B',lat:0,lon:1},{id:'c',name:'C',lat:0,lon:2}];
  it('uses geographic metres rather than degree differences',()=>{
    expect(geographicDistance(line[0],line[1])).toBeCloseTo(111319.49,2);
    expect(allCityRadius(line,'a',1)).toBe(228000);
  });
  it('uses only occupied round-robin origins without dropping destination cities',()=>{
    expect(movementOrigins(FOG_CITIES,'distributed',2).map(c=>c.id)).toEqual(['Sopron_fog2','Szombathely_fog2']);
    expect(movementOrigins(FOG_CITIES,'distributed',100).length).toBe(9);
    expect(allCityRadius(FOG_CITIES,'distributed',1)).toBe(381000);
    expect(allCityRadius(FOG_CITIES,'distributed',9)).toBe(384000);
  });
  it('includes every destination centre plus a margin from every occupied origin',()=>{
    for(const placement of ['distributed',...FOG_CITIES.map(c=>c.id)]) {
      const radius=allCityRadius(FOG_CITIES,placement,9)!;
      expect(radius).toBeLessThanOrEqual(500000);
      for(const origin of movementOrigins(FOG_CITIES,placement,9)) for(const city of FOG_CITIES)
        expect(radius-geographicDistance(origin,city)).toBeGreaterThanOrEqual(5000);
    }
  });
  it('does not present a large boundary as enough time to visit distant cities',()=>{
    const a=assessMovementRange(line,'a',1,228000,20,10,120)!;
    expect(a.minWithinRadius).toBe(3);expect(a.maxWithinTime).toBe(1);
    expect(a.origins[0].directMinutes).toBeCloseTo((222638.981586-20000)/600,5);
  });
  it('requires both the activity boundary and travel budget to allow a destination',()=>{
    expect(assessMovementRange(line,'a',1,90000,20,50,1440)!.maxWithinTime).toBe(1);
    expect(assessMovementRange(line,'a',1,92000,20,50,1440)!.maxWithinTime).toBe(2);
    const atRest=assessMovementRange(line,'a',1,228000,20,0,480)!;
    expect(atRest.maxWithinTime).toBe(1);expect(atRest.origins[0].directMinutes).toBeNull();
  });
  it('rejects invalid origins and nonfinite assessment values without fabricated counts',()=>{
    for(const placement of ['Budapest_cloud','missing','custom'])expect(allCityRadius(FOG_CITIES,placement,9)).toBeNull();
    for(const count of [0,101,NaN,1.5])expect(allCityRadius(FOG_CITIES,'distributed',count)).toBeNull();
    for(const radius of [0,500001,NaN,Infinity])expect(assessMovementRange(line,'a',1,radius,20,10,120)).toBeNull();
  });
});

describe('Automatic movement launch configuration',()=>{
  let s:SimulationSetup;
  beforeEach(()=>{s=new SimulationSetup();s.strategy='random-walk';});
  it('freezes new scene defaults as numeric metres while retaining model and control settings',()=>{
    const cfg=s.buildConfig();expect(cfg.movementRangeMode).toBe('all-cities');
    expect(cfg.radius).toBe(384000);expect(cfg.cityCoverageKm).toBe(30);
    expect(cfg.capacityControl).toBeTrue();expect(cfg.models).toEqual(['IMM/Kalman']);
    expect(cfg.loadModels).toEqual(['LSTM']);expect(s.config.radius).toBe(800);
  });
  it('recomputes for the actual starting city and device placement',()=>{
    s.config.cityPlacement='Gyor_fog1';expect(s.buildConfig().radius).toBe(306000);
    s.config.cityPlacement='distributed';s.config.devices=1;expect(s.buildConfig().radius).toBe(381000);
    s.config.devices=9;expect(s.buildConfig().radius).toBe(384000);
  });
  it('keeps a custom radius draft when toggling automatic mode or coverage',()=>{
    s.config.movementRangeMode='custom';s.config.radius=75000;s.config.cityCoverageKm=20;
    expect(s.buildConfig().radius).toBe(75000);
    s.config.movementRangeMode='all-cities';expect(s.buildConfig().radius).toBe(384000);
    s.config.cityCoverageKm=100;expect(s.buildConfig().radius).toBe(384000);
    s.config.movementRangeMode='custom';expect(s.buildConfig().radius).toBe(75000);
    expect(s.buildConfig().cityCoverageKm).toBe(100);
  });
  it('preserves legacy values when the optional mode is absent',()=>{
    delete s.config.movementRangeMode;s.config.radius=800;s.config.cityCoverageKm=20;
    const cfg=s.buildConfig();expect(cfg.radius).toBe(800);expect(cfg.cityCoverageKm).toBe(20);
    expect(cfg.movementRangeMode).toBeUndefined();
  });
  it('does not send automatic random-walk settings to geographic fixed routes',()=>{
    s.strategy='nomadic';s.routeSource='geographic';const cfg=s.buildConfig();
    expect(cfg.routeCoordinates).toEqual([[47.7,16.6],[47.65,16.7]]);
    expect(cfg.movementRangeMode).toBeUndefined();
    s.strategy='random-walk';expect(s.buildConfig().radius).toBe(384000);
  });
  it('rejects automatic mode for incompatible infrastructure',()=>{
    s.config.infrastructure='two-node';expect(()=>s.buildConfig()).toThrow();
    s.config.movementRangeMode='custom';expect(s.buildConfig().radius).toBe(800);
  });
});

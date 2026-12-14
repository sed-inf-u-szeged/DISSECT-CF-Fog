import {SimulationSetup} from './simulation-setup';

describe('Regional movement launch contract',()=>{
  let s:SimulationSetup;
  beforeEach(()=>{s=new SimulationSetup();s.strategy='random-walk';s.config.capacityControl=true;s.config.movementRangeMode='custom';s.config.cityCoverageKm=20;});
  it('submits a larger regional radius in metres and preserves coverage and control',()=>{
    for(const radius of [800,100000,500000]) {
      s.config.radius=radius;const config=s.buildConfig();
      expect(config.radius).toBe(radius);expect(config.cityCoverageKm).toBe(20);
      expect(config.speedMin).toBe(2);expect(config.speedMax).toBe(6);
      expect(config.capacityControl).toBeTrue();
    }
  });
  it('rejects invalid and unreachable movement settings before launch',()=>{
    for(const radius of [500001,0,360,NaN,Infinity,null as unknown as number]) {
      s.config.radius=radius;expect(()=>s.buildConfig()).toThrow();
    }
    s.config.radius=361;expect(()=>s.buildConfig()).not.toThrow();
  });
  it('retains the original local radius bound for the two-node profile',()=>{
    s.config.infrastructure='two-node';expect(s.movementRadiusMax).toBe(10000);
    s.config.radius=10001;expect(s.fieldError('Movement radius')).not.toBe('');
  });
  it('does not expand local coordinate limits when switching movement modes',()=>{
    s.config.radius=500000;s.strategy='nomadic';s.routeSource='coordinates';
    s.waypoints[0].east=10001;expect(()=>s.buildConfig()).toThrow();
    s.routeSource='cities';s.routeEnd='return';
    expect(s.buildConfig().routeCities).toEqual(['Sopron_fog2','Szombathely_fog2','Sopron_fog2']);
    expect(s.buildConfig().capacityControl).toBeTrue();
  });
});

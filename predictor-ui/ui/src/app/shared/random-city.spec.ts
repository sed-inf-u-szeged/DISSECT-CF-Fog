import {SimulationSetup} from './simulation-setup';
describe('Natural random city setup',()=>{
  it('defaults to random cities with documented styles and no route payload',()=>{
    const s=new SimulationSetup(),c=s.buildConfig();
    expect(c.strategy).toBe('random-city');expect(c.cityPlacement).toBe('random-area');
    expect(c.movementStyle).toBe('balanced');expect(c.speedMin).toBe(20);expect(c.speedMax).toBe(27.78);
    expect(c.movementRangeMode).toBeUndefined();expect(c.routeCoordinates).toBeUndefined();expect(c.routeCities).toBeUndefined();
    expect(c.waypoints).toEqual([]);expect(c.repeatRoute).toBeFalse();
    expect(s.movementStyles.length).toBe(3);expect(s.movementStyles.every(x=>x.description.length>40)).toBeTrue();
    expect(c.seed>=0&&c.seed<=2147483647&&Number.isInteger(c.seed)).toBeTrue();
  });
  it('retains explicit seeds and validates speed/style independently of hidden legacy radius',()=>{
    const s=new SimulationSetup();s.automaticSeed=false;s.config.seed=127;s.config.radius=1;
    expect(s.buildConfig().seed).toBe(127);expect(s.buildConfig()).toEqual(s.buildConfig());
    s.citySpeedMin=0;expect(()=>s.buildConfig()).toThrow();s.citySpeedMin=20;
    s.citySpeedMax=19;expect(()=>s.buildConfig()).toThrow();s.citySpeedMax=20;
    expect(()=>s.buildConfig()).not.toThrow();s.movementStyle='bad' as any;expect(()=>s.buildConfig()).toThrow();
  });
  it('generates a seed only when launching and respects a manual seed',()=>{
    const s=new SimulationSetup();let calls=0;
    spyOn(globalThis.crypto,'getRandomValues').and.callFake(((array:Uint32Array)=>{array[0]=++calls;return array;}) as any);
    expect(s.buildConfig().seed).toBe(42);expect(calls).toBe(0);
    expect(s.buildConfig(true).seed).toBe(1);expect(s.buildConfig(true).seed).toBe(2);
    s.automaticSeed=false;s.config.seed=52;expect(s.buildConfig(true).seed).toBe(52);expect(calls).toBe(2);
  });
  it('strips inactive city-style fields when switching to fixed or legacy movement',()=>{
    const s=new SimulationSetup();s.config.movementStyle='varied';
    s.strategy='nomadic';let c=s.buildConfig();expect(c.movementStyle).toBeUndefined();expect(c.waypoints.length).toBe(3);
    s.strategy='random-walk';c=s.buildConfig();expect(c.movementStyle).toBeUndefined();expect(c.movementRangeMode).toBe('all-cities');
    s.strategy='random-city';expect(s.buildConfig().movementStyle).toBe('balanced');
  });
});

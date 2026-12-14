import {SimulationSetup} from '../../shared/simulation-setup';
import {SimulationRoutePreviewComponent} from './simulation-route-preview.component';

describe('Route preview state without a browser',()=>{
  let c:SimulationRoutePreviewComponent,s:SimulationSetup;
  beforeEach(()=>{
    s=new SimulationSetup();s.strategy='nomadic';s.routeSource='cities';
    s.routeEnd='return';s.config.speed=15;s.config.capacityControl=true;s.config.cityCoverageKm=20;
    c=new SimulationRoutePreviewComponent();c.setup=s;c.ngDoCheck();
  });
  it('updates coverage and speed without changing the route or capacity setting',()=>{
    const config=s.buildConfig();expect(c.plan.gapMetres).toBeGreaterThan(31000);
    s.config.cityCoverageKm=30;c.ngDoCheck();expect(c.plan.gapMetres).toBe(0);
    const minutes=c.plan.minutes!;s.config.speed=30;c.ngDoCheck();
    expect(c.plan.minutes).toBeCloseTo(minutes/2,6);
    expect(s.buildConfig().routeCities).toEqual(config.routeCities);
    expect(s.config.capacityControl).toBeTrue();expect(c.markers.length).toBe(2);
  });
  it('draws nine fog boundaries and a cloud without an access circle',()=>{
    c.fit('network');expect(c.nodes.length).toBe(10);
    expect(c.nodes.filter(n=>!!n.outline).length).toBe(9);
    expect(c.nodes.find(n=>n.cloud)!.outline).toBe('');
  });
  it('preserves manual zoom on speed edits and fits changed geography',()=>{
    c.zoom(.75);const width=c.camera.width;s.config.speed=20;c.ngDoCheck();
    expect(c.camera.width).toBe(width);expect(c.view).toBe('custom');
    s.config.cityCoverageKm=30;c.ngDoCheck();expect(c.view).toBe('coverage');
  });
  it('supports keyboard navigation without changing the submitted scenario',()=>{
    const before=s.buildConfig(),x=c.camera.x;
    c.key({key:'ArrowRight',preventDefault:()=>{}} as KeyboardEvent);
    expect(c.camera.x).toBeGreaterThan(x);
    c.key({key:'Home',preventDefault:()=>{}} as KeyboardEvent);
    expect(c.view).toBe('coverage');expect(s.buildConfig()).toEqual(before);
  });
  it('clears route statistics for invalid fields and flags an unfinished journey',()=>{
    s.config.minutes=120;c.ngDoCheck();expect(c.tooShort).toBeTrue();s.config.minutes=480;c.ngDoCheck();expect(c.tooShort).toBeFalse();
    s.cityStops[0].city='';c.ngDoCheck();expect(c.plan.valid).toBeFalse();
    expect(c.segments).toEqual([]);expect(c.markers).toEqual([]);
  });
});

import {ComponentFixture,TestBed} from '@angular/core/testing';
import {SimulationSetup} from '../../shared/simulation-setup';
import {SimulationRoutePreviewComponent} from './simulation-route-preview.component';

describe('Route preview interaction',()=>{
  let fixture:ComponentFixture<SimulationRoutePreviewComponent>;
  let c:SimulationRoutePreviewComponent;
  let s:SimulationSetup;
  beforeEach(async()=>{
    await TestBed.configureTestingModule({imports:[SimulationRoutePreviewComponent]}).compileComponents();
    fixture=TestBed.createComponent(SimulationRoutePreviewComponent);c=fixture.componentInstance;
    s=new SimulationSetup();s.strategy='nomadic';s.routeSource='cities';s.routeEnd='return';s.config.speed=15;
    c.setup=s;fixture.detectChanges();
  });
  it('updates coverage, distance and speed without changing the editable route',()=>{
    const before=s.buildConfig();expect(fixture.nativeElement.querySelectorAll('path.uncovered').length).toBeGreaterThan(0);
    s.config.cityCoverageKm=30;fixture.detectChanges();expect(fixture.nativeElement.querySelectorAll('path.uncovered').length).toBe(0);
    const time=c.plan.minutes!;s.config.speed=30;fixture.detectChanges();expect(c.plan.minutes).toBeCloseTo(time/2,6);
    expect(s.buildConfig().routeCities).toEqual(before.routeCities);
    expect(c.markers.length).toBe(2);expect(c.markers[0].label).toBe('S / 2');
  });
  it('shows all nine coverage outlines and the cloud without a coverage outline',()=>{
    c.fit('network');fixture.detectChanges();
    expect(c.nodes.filter(n=>!!n.outline).length).toBe(9);
    expect(c.nodes.find(n=>n.cloud)!.outline).toBe('');
    expect(fixture.nativeElement.querySelectorAll('.node').length).toBe(10);
    expect(fixture.nativeElement.querySelectorAll('rect.cloud').length).toBe(1);
  });
  it('keeps manual zoom on speed edits and resets fit on geographic changes',()=>{
    c.zoom(.75);const width=c.camera.width;s.config.speed=20;fixture.detectChanges();
    expect(c.camera.width).toBe(width);expect(c.view).toBe('custom');
    s.config.cityCoverageKm=30;fixture.detectChanges();expect(c.view).toBe('coverage');
  });
  it('supports keyboard panning and fit reset without changing configuration',()=>{
    const before=s.buildConfig(),x=c.camera.x;
    c.key(new KeyboardEvent('keydown',{key:'ArrowRight'}));expect(c.camera.x).toBeGreaterThan(x);
    c.key(new KeyboardEvent('keydown',{key:'Home'}));expect(c.view).toBe('coverage');
    expect(s.buildConfig()).toEqual(before);
  });
  it('suppresses route statistics and path for incomplete fields',()=>{
    s.cityStops[0].city='';fixture.detectChanges();
    expect(c.segments).toEqual([]);expect(fixture.nativeElement.querySelector('.empty')).not.toBeNull();
    expect(fixture.nativeElement.textContent).not.toMatch(/NaN|Infinity/);
    expect(fixture.nativeElement.querySelector('.coverage-result')).toBeNull();
  });
});

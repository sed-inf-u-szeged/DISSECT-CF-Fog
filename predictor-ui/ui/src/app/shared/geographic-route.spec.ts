import {SimulationSetup} from './simulation-setup';
import {createRoutePlan} from './route-preview';
import {SimulationSetupComponent} from '../components/simulation-setup/simulation-setup.component';
import {SimulationRoutePreviewComponent} from '../components/simulation-route-preview/simulation-route-preview.component';

describe('Geographic fixed-route contract',()=>{
  let s:SimulationSetup;
  beforeEach(()=>{s=new SimulationSetupComponent();s.strategy='nomadic';s.config.capacityControl=true;
    s.geographicStart={lat:47.68,lon:16.65};s.geographicWaypoints=[{id:100,lat:47.25,lon:16.7}];});
  it('uses geographic editing in the actual component and submits exact off-centre coordinates',()=>{
    const cfg=s.buildConfig();expect(s.usingGeographic).toBeTrue();
    expect(cfg.cityPlacement).toBe('custom');expect(cfg.latitude).toBe(47.68);expect(cfg.longitude).toBe(16.65);
    expect(cfg.routeCoordinates).toEqual([[47.68,16.65],[47.25,16.7]]);
    expect(cfg.routeCities).toBeUndefined();expect(cfg.waypoints).toEqual([]);expect(cfg.capacityControl).toBeTrue();
  });
  it('switching city reference never changes submitted route or device origin',()=>{
    const before=s.buildConfig();s.referenceCity='Gyor_fog1';expect(s.referenceNode.name).toBe('Győr');
    expect(s.buildConfig()).toEqual(before);
  });
  it('copies a reference only into the explicitly selected point',()=>{
    const start={...s.geographicStart};s.referenceCity='Gyor_fog1';s.useReference(s.geographicWaypoints[0]);
    expect(s.geographicWaypoints[0]).toEqual({id:100,lat:47.6,lon:17.6});expect(s.geographicStart).toEqual(start);
    s.useReference(s.geographicStart);expect(s.geographicStart).toEqual({lat:47.6,lon:17.6});expect(s.issues.length).toBeGreaterThan(0);
  });
  it('shows coverage for off-centre, outside and overlapping locations',()=>{
    expect(s.coverageAt(s.geographicStart)).toBe('Within Sopron coverage');
    expect(s.coverageAt({lat:48.9,lon:22.8})).toBe('Outside fog coverage');
    s.config.cityCoverageKm=40;const coverage=s.coverageAt({lat:47.45,lon:16.6});
    expect(coverage).toContain('Sopron');expect(coverage).toContain('Szombathely');
  });
  it('does not constrain a route to city coverage',()=>{
    s.geographicStart={lat:48.9,lon:22.8};s.geographicWaypoints[0]={id:100,lat:48.8,lon:22.7};
    expect(s.issues).toEqual([]);const plan=createRoutePlan(s);expect(plan.valid).toBeTrue();
    expect(plan.intersected).toEqual([]);expect(plan.gapMetres).toBeCloseTo(plan.metres,4);
  });
  it('rejects missing and invalid geographic input before launching',()=>{
    for(const start of [{lat:null,lon:16},{lat:NaN,lon:16},{lat:44.9,lon:16},{lat:47,lon:23.1}]){
      s.geographicStart=start;expect(()=>s.buildConfig()).toThrow();expect(createRoutePlan(s).valid).toBeFalse();
    }
  });
  it('rejects coincident and tiny routes',()=>{
    s.geographicWaypoints[0]={id:100,...s.geographicStart};expect(()=>s.buildConfig()).toThrow();
    s.geographicWaypoints[0].lat=47.6801;expect(()=>s.buildConfig()).toThrow();
  });
  it('return and repeat close to the custom start without duplicating an existing closure',()=>{
    s.routeEnd='return';expect(s.autoReturn).toBeTrue();expect(s.buildConfig().routeCoordinates!.at(-1)).toEqual([47.68,16.65]);
    expect(s.buildConfig().repeatRoute).toBeFalse();s.routeEnd='repeat';expect(s.buildConfig().repeatRoute).toBeTrue();
    s.geographicWaypoints.push({id:101,...s.geographicStart});s.geographicCount=2;
    expect(s.autoReturn).toBeFalse();expect(s.buildConfig().routeCoordinates!.length).toBe(3);
  });
  it('supports ordered edits and removal confirmation without dropping coordinates silently',()=>{
    s.resize('geographic',2);s.geographicWaypoints[1].lat=47.6;s.geographicWaypoints[1].lon=17.6;
    s.move('geographic',1,-1);expect(s.buildConfig().routeCoordinates![1]).toEqual([47.6,17.6]);
    s.resize('geographic',1);expect(()=>s.buildConfig()).toThrow();s.resolveRemoval(false);expect(s.geographicWaypoints.length).toBe(2);
    s.requestRemove('geographic',0);s.resolveRemoval(true);expect(s.buildConfig().routeCoordinates![1]).toEqual([47.25,16.7]);
  });
  it('keeps stable unique row identities after many additions and removals',()=>{
    s.resize('geographic',98);s.resize('geographic',1);s.resolveRemoval(true);s.resize('geographic',98);
    expect(new Set(s.geographicWaypoints.map(p=>p.id)).size).toBe(98);
  });
  it('does not leak geographic or legacy route fields into random-walk launches',()=>{
    s.config.routeCities=['Sopron_fog2','Gyor_fog1'];s.config.routeCoordinates=[[47,16],[47.1,16.1]];
    s.strategy='random-walk';const cfg=s.buildConfig();expect(cfg.routeCoordinates).toBeUndefined();expect(cfg.routeCities).toBeUndefined();
    expect(cfg.cityPlacement).toBe('distributed');expect(cfg.radius).toBe(384000);expect(cfg.movementRangeMode).toBe('all-cities');
  });
  it('copies the submitted array independently of the editable fields',()=>{
    const cfg=s.buildConfig();cfg.routeCoordinates![0][0]=48;expect(s.geographicStart.lat).toBe(47.68);
  });
  it('maps every device to the custom start without falsely assigning them to node centres',()=>{
    const plan=createRoutePlan(s);expect(plan.points[0]).toEqual({lat:s.geographicStart.lat!,lon:s.geographicStart.lon!});expect(plan.groupSize).toBe(9);
    expect(plan.nodes.reduce((n,node)=>n+node.devices,0)).toBe(0);expect(plan.originId).toBe('custom');
    expect(plan.nodes.filter(n=>!n.cloud).length).toBe(9);
  });
  it('changes reference focus and keyboard map controls without changing simulation inputs',()=>{
    const c=new SimulationRoutePreviewComponent();c.setup=s;c.ngDoCheck();const before=s.buildConfig();
    c.selectReference('Gyor_fog1');c.ngDoCheck();expect(c.view).toBe('custom');expect(s.buildConfig()).toEqual(before);
    c.key({key:'Home',preventDefault:()=>{}} as KeyboardEvent);expect(c.view).toBe('coverage');expect(s.buildConfig()).toEqual(before);
    expect(c.routeSequence).toBe('Start → 1');
  });
  it('recomputes route geometry on coordinate edits but preserves zoom on speed edits',()=>{
    const c=new SimulationRoutePreviewComponent();c.setup=s;c.ngDoCheck();c.zoom(.75);const width=c.camera.width;
    s.config.speed=20;c.ngDoCheck();expect(c.camera.width).toBe(width);
    s.geographicStart.lon=16.8;c.ngDoCheck();expect(c.view).toBe('coverage');expect(c.plan.points[0].lon).toBe(16.8);
  });
});

import {SimulationSetup} from './simulation-setup';
import {coverageGaps,coverageInterval,coverageOutline,createRoutePlan,destination,geoDistance,interpolate,offsetPoint,previewNodes,projectPoint} from './route-preview';

describe('Planned route geometry and simulator contract',()=>{
  let s:SimulationSetup;
  beforeEach(()=>{s=new SimulationSetup();s.strategy='nomadic';s.routeSource='cities';s.config.speed=15;s.config.cityCoverageKm=20;});

  it('finds the Sopron–Szombathely 20 km gap and the 30 km overlap',()=>{
    let p=createRoutePlan(s);
    expect(p.valid).toBeTrue();expect(p.metres).toBeCloseTo(55659.7454,2);
    expect(p.gapMetres).toBeCloseTo(15659.7454,2);
    expect(p.intersected).toEqual(['Sopron_fog2','Szombathely_fog2']);
    s.config.cityCoverageKm=30;p=createRoutePlan(s);
    expect(p.gapMetres).toBe(0);expect(p.legs[0].gaps).toEqual([]);
    expect(p.minutes!).toBeCloseTo(61.84416,4);
  });
  it('counts both legs of a return and one full loop without modifying the submitted route',()=>{
    s.routeEnd='return';const config=s.buildConfig();let p=createRoutePlan(s);
    expect(p.legs.length).toBe(2);expect(p.metres).toBeCloseTo(111319.4908,2);
    expect(p.gapMetres).toBeCloseTo(31319.4908,2);expect(p.legs[1].label).toBe('1 → Start');
    expect(s.buildConfig()).toEqual(config);
    s.routeEnd='repeat';p=createRoutePlan(s);expect(p.legs.length).toBe(2);
    expect(s.buildConfig().repeatRoute).toBeTrue();
  });
  it('uses the speed only for estimated travel time',()=>{
    const first=createRoutePlan(s);s.config.speed=30;const fast=createRoutePlan(s);
    expect(fast.minutes).toBeCloseTo(first.minutes!/2,6);expect(fast.gapMetres).toBe(first.gapMetres);
    expect(fast.points).toEqual(first.points);
  });
  it('keeps the cloud out of coverage and out of device placement',()=>{
    const cloud=previewNodes(s).find(n=>n.cloud)!;
    expect(cloud.id).toBe('Budapest_cloud');expect(cloud.devices).toBe(0);
    s.cityStart='Gyor_fog1';s.cityStops[0].city='Gyongyos_fog1';s.config.cityCoverageKm=1;
    const p=createRoutePlan(s);expect(p.intersected).not.toContain('Budapest_cloud');
    s.cityStops[0].city='Budapest_cloud';expect(createRoutePlan(s).valid).toBeFalse();
  });
  it('groups the actual device origins using the backend modulo-nine placement',()=>{
    s.config.devices=100;s.routeSource='coordinates';
    const p=createRoutePlan(s,'Szombathely_fog2');
    expect(p.origins.length).toBe(9);expect(p.origins.reduce((sum,n)=>sum+n.devices,0)).toBe(100);
    expect(p.origins[0].devices).toBe(12);expect(p.groupSize).toBe(11);
    expect(p.points[0].lat).toBeCloseTo(47.2,9);
    expect(s.config.cityPlacement).toBe('distributed');
    s.routeSource='cities';const city=createRoutePlan(s);
    expect(city.groupSize).toBe(100);expect(city.origins.length).toBe(1);
  });
  it('translates local coordinates east then north at the selected origin',()=>{
    s.routeSource='coordinates';s.config.cityPlacement='Debrecen_fog2';
    s.waypoints=[{id:1,east:-1000,north:2000}];s.waypointCount=1;
    const p=createRoutePlan(s);const first=p.points[0];
    const expected=destination(destination(first,1000,270),2000,0);
    expect(p.points[1]).toEqual(expected);
    expect(geoDistance(first,offsetPoint(first,0,1000))).toBeCloseTo(1000,5);
    expect(geoDistance(first,offsetPoint(first,1000,0))).toBeCloseTo(1000,5);
  });
  it('does not silently treat missing or invalid values as zero',()=>{
    s.routeSource='coordinates';s.waypoints[0].east=null;expect(createRoutePlan(s).valid).toBeFalse();
    s.waypoints[0].east=Infinity;expect(createRoutePlan(s).valid).toBeFalse();
    s.waypoints[0].east=10001;expect(createRoutePlan(s).valid).toBeFalse();
    s.routeSource='cities';s.cityStops[0].city='';expect(createRoutePlan(s).valid).toBeFalse();
    s.cityStops[0].city=s.cityStart;expect(createRoutePlan(s).valid).toBeFalse();
    s.cityStops[0].city='Szombathely_fog2';s.config.speed=0;
    expect(createRoutePlan(s).minutes).toBeNull();
    s.config.cityCoverageKm=NaN;expect(createRoutePlan(s).radius).toBeNull();
  });
  it('falls back to an occupied preview group after reducing device count',()=>{
    s.routeSource='coordinates';s.config.devices=1;
    const p=createRoutePlan(s,'Debrecen_fog2');expect(p.originId).toBe('Sopron_fog2');expect(p.groupSize).toBe(1);
  });
  it('unions overlaps without double counting and preserves an interior gap',()=>{
    expect(coverageGaps([{from:0,to:.6},{from:.4,to:1}])).toEqual([]);
    expect(coverageGaps([{from:.7,to:1},{from:0,to:.2},{from:.1,to:.4}])).toEqual([{from:.4,to:.7}]);
    expect(coverageGaps([])).toEqual([{from:0,to:1}]);
  });
  it('finds a narrow circle crossing and refines both geographic boundary points',()=>{
    const a={lat:47.7,lon:16.6},b={lat:47.2,lon:16.6},centre=interpolate(a,b,.537);
    const hit=coverageInterval(a,b,centre,1)!;
    expect(hit.from).toBeLessThan(.537);expect(hit.to).toBeGreaterThan(.537);
    expect(geoDistance(interpolate(a,b,hit.from),centre)).toBeCloseTo(1,4);
    expect(geoDistance(interpolate(a,b,hit.to),centre)).toBeCloseTo(1,4);
    expect(coverageInterval(a,b,{lat:48,lon:20},1000)).toBeNull();
  });
  it('draws geodesic coverage outlines in the same east-right, north-up projection as routes',()=>{
    const origin={lat:47.7,lon:16.6};
    const circle=coverageOutline(origin,20000);
    expect(circle.every(p=>Math.abs(geoDistance(origin,p)-20000)<.00001)).toBeTrue();
    expect(projectPoint(circle[0],origin).y).toBeCloseTo(-20000,5);
    expect(projectPoint(circle[24],origin).x).toBeGreaterThan(19990);
    expect(projectPoint(origin,origin)).toEqual({x:0,y:-0});
  });
});

import {GeographicPoint, geographicDistance} from './geographic-route';

export interface RangeCity extends GeographicPoint {readonly id:string;readonly name:string;}
export interface OriginRange {
  city:RangeCity;farthest:RangeCity;distanceM:number;withinRadius:number;withinTime:number;
  directMinutes:number|null;
}
export interface MovementRangeAssessment {
  radiusM:number;origins:OriginRange[];cityCount:number;
  minWithinRadius:number;maxWithinRadius:number;minWithinTime:number;maxWithinTime:number;
}
export const ALL_CITY_MARGIN_M=5000;
export const REGIONAL_RADIUS_MAX_M=500000;

/** Same first-N / round-robin placement as CityTopology.deviceOrigin. */
export function movementOrigins(cities:ReadonlyArray<RangeCity>,placement:unknown,devices:number):RangeCity[] {
  if(!Number.isInteger(devices)||devices<1||devices>100)return [];
  if(placement==='distributed')return cities.slice(0,Math.min(devices,cities.length));
  return cities.filter(c=>c.id===placement);
}

/** Covers every fog centre from every occupied origin, plus 5 km, rounded up to km.
 * This is a geometric boundary; it is not a prediction of random-walk displacement. */
export function allCityRadius(cities:ReadonlyArray<RangeCity>,placement:unknown,devices:number):number|null {
  const origins=movementOrigins(cities,placement,devices);
  if(!origins.length||!cities.length)return null;
  const distance=Math.max(...origins.flatMap(a=>cities.map(b=>geographicDistance(a,b))));
  if(!Number.isFinite(distance))return null;
  return Math.ceil((distance+ALL_CITY_MARGIN_M)/1000)*1000;
}

/** Optimistic individual reachability only. Does not imply a tour, a random arrival,
 * an administrative city boundary or an actual service connection. */
export function assessMovementRange(cities:ReadonlyArray<RangeCity>,placement:unknown,devices:number,
    radiusM:number,coverageKm:number,maxSpeed:number,minutes:number):MovementRangeAssessment|null {
  const starts=movementOrigins(cities,placement,devices);
  if(!starts.length||![radiusM,coverageKm,maxSpeed,minutes].every(Number.isFinite)
      ||radiusM<=0||radiusM>REGIONAL_RADIUS_MAX_M||coverageKm<1||coverageKm>100
      ||!Number.isInteger(coverageKm)||maxSpeed<0||maxSpeed>50||minutes<=0)return null;
  const coverageM=coverageKm*1000,travelM=Math.min(radiusM,maxSpeed*minutes*60);
  const origins=starts.map(city=>{
    const distances=cities.map(target=>({target,d:geographicDistance(city,target)}));
    const farthest=distances.reduce((a,b)=>a.d>=b.d?a:b);
    const entryM=Math.max(0,farthest.d-coverageM);
    return {city,farthest:farthest.target,distanceM:farthest.d,
      withinRadius:distances.filter(x=>x.d<=radiusM+coverageM+1e-6).length,
      withinTime:distances.filter(x=>x.d<=travelM+coverageM+1e-6).length,
      directMinutes:entryM===0?0:maxSpeed>0?entryM/maxSpeed/60:null};
  });
  return {radiusM,origins,cityCount:cities.length,
    minWithinRadius:Math.min(...origins.map(x=>x.withinRadius)),maxWithinRadius:Math.max(...origins.map(x=>x.withinRadius)),
    minWithinTime:Math.min(...origins.map(x=>x.withinTime)),maxWithinTime:Math.max(...origins.map(x=>x.withinTime))};
}

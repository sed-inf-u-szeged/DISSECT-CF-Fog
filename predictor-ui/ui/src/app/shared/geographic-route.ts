/** Regional route inputs for the Hungary simulation, not administrative borders. */
export const ROUTE_REGION = {minLat:45,maxLat:49.5,minLon:15,maxLon:23} as const;
export interface GeographicPoint {lat:number;lon:number;}
export interface GeographicDraft {lat:number|null;lon:number|null;}
export interface GeographicWaypoint extends GeographicDraft {id:number;}

export function validGeographicPoint(p:GeographicDraft):p is GeographicPoint {
  return typeof p.lat==='number'&&Number.isFinite(p.lat)&&p.lat>=ROUTE_REGION.minLat&&p.lat<=ROUTE_REGION.maxLat&&
    typeof p.lon==='number'&&Number.isFinite(p.lon)&&p.lon>=ROUTE_REGION.minLon&&p.lon<=ROUTE_REGION.maxLon;
}
export function geographicDistance(a:GeographicPoint,b:GeographicPoint):number {
  const rad=Math.PI/180;
  const h=Math.sin((b.lat-a.lat)*rad/2)**2+Math.cos(a.lat*rad)*Math.cos(b.lat*rad)*Math.sin((b.lon-a.lon)*rad/2)**2;
  return 12756274*Math.asin(Math.sqrt(Math.max(0,Math.min(1,h))));
}
export function pointCoverage(p:GeographicDraft,nodes:ReadonlyArray<GeographicPoint&{name:string}>,radiusKm:unknown):string {
  if(!validGeographicPoint(p))return 'Enter valid coordinates';
  if(typeof radiusKm!=='number'||!Number.isInteger(radiusKm)||radiusKm<1||radiusKm>100)return 'Enter a valid fog access radius';
  const covered=nodes.filter(n=>geographicDistance(p,n)<=radiusKm*1000+.000001).map(n=>n.name);
  return covered.length?'Within '+covered.join(' / ')+' coverage':'Outside fog coverage';
}

import {FOG_CITIES, SimulationSetup} from './simulation-setup';
import {validGeographicPoint} from './geographic-route';

export interface GeoPoint {lat:number;lon:number;}
export interface PreviewNode extends GeoPoint {id:string;name:string;cloud:boolean;devices:number;}
export interface CoverageInterval {from:number;to:number;}
export interface PreviewLeg {
  from:GeoPoint;to:GeoPoint;label:string;metres:number;arrivalMinutes:number|null;
  gaps:CoverageInterval[];gapMetres:number;
}
export interface RoutePlan {
  points:GeoPoint[];nodes:PreviewNode[];legs:PreviewLeg[];origins:PreviewNode[];
  originId:string;groupSize:number;metres:number;minutes:number|null;radius:number|null;
  gapMetres:number;intersected:string[];valid:boolean;
}
export interface MapPoint {x:number;y:number;}
const EARTH=6378137;
const RAD=Math.PI/180;

/** Same sphere and distance definition as GeoLocation.calculateDistance. */
export function geoDistance(a:GeoPoint,b:GeoPoint):number {
  const h=Math.sin((b.lat-a.lat)*RAD/2)**2+
    Math.cos(a.lat*RAD)*Math.cos(b.lat*RAD)*Math.sin((b.lon-a.lon)*RAD/2)**2;
  return 2*EARTH*Math.asin(Math.sqrt(Math.max(0,Math.min(1,h))));
}

/** Same bearing convention as GeoLocation.nextLocation (degrees clockwise from north). */
export function destination(p:GeoPoint,metres:number,bearing:number):GeoPoint {
  const a=metres/EARTH,b=bearing*RAD,lat=p.lat*RAD;
  const y=Math.asin(Math.sin(lat)*Math.cos(a)+Math.cos(lat)*Math.sin(a)*Math.cos(b));
  const x=p.lon*RAD+Math.atan2(Math.sin(b)*Math.sin(a)*Math.cos(lat),Math.cos(a)-Math.sin(lat)*Math.sin(y));
  return {lat:y/RAD,lon:x/RAD};
}

/** The backend translates east first, then north, separately from the original start. */
export function offsetPoint(origin:GeoPoint,east:number,north:number):GeoPoint {
  return destination(destination(origin,Math.abs(east),east>=0?90:270),Math.abs(north),north>=0?0:180);
}

/** NomadicMobilityStrategy advances linearly in latitude / longitude between destinations. */
export function interpolate(a:GeoPoint,b:GeoPoint,t:number):GeoPoint {
  return {lat:a.lat+(b.lat-a.lat)*t,lon:a.lon+(b.lon-a.lon)*t};
}

// Subdivision follows the configured line, rather than replacing it with a great-circle route.
export function legDistance(a:GeoPoint,b:GeoPoint):number {
  const count=Math.max(1,Math.ceil(geoDistance(a,b)/1000));
  let length=0,previous=a;
  for(let i=1;i<=count;i++) {const p=interpolate(a,b,i/count);length+=geoDistance(previous,p);previous=p;}
  return length;
}

/** Circle intersection on the regional Hungary routes. Distance along each short geographic
 * segment is unimodal. Locate its minimum and refine both crossings (no coarse sampling that
 * could miss a small overlap). These are geometric intervals, never handover decisions. */
export function coverageInterval(a:GeoPoint,b:GeoPoint,centre:GeoPoint,radius:number):CoverageInterval|null {
  if(!(radius>0)||!Number.isFinite(radius))return null;
  const distance=(t:number)=>geoDistance(interpolate(a,b,t),centre);
  let low=0,high=1;
  for(let i=0;i<48;i++) {
    const l=low+(high-low)/3,r=high-(high-low)/3;
    if(distance(l)<distance(r))high=r;else low=l;
  }
  const nearest=(low+high)/2;
  if(distance(nearest)>radius)return null;
  let from=0,to=1;
  if(distance(0)>radius) {
    low=0;high=nearest;
    for(let i=0;i<40;i++){const m=(low+high)/2;if(distance(m)>radius)low=m;else high=m;}
    from=(low+high)/2;
  }
  if(distance(1)>radius) {
    low=nearest;high=1;
    for(let i=0;i<40;i++){const m=(low+high)/2;if(distance(m)<=radius)low=m;else high=m;}
    to=(low+high)/2;
  }
  return {from,to};
}

export function coverageGaps(intervals:CoverageInterval[]):CoverageInterval[] {
  let end=0;const gaps:CoverageInterval[]=[];
  for(const p of intervals.slice().sort((a,b)=>a.from-b.from)) {
    if(p.from>end+1e-8)gaps.push({from:end,to:p.from});
    end=Math.max(end,p.to);
  }
  if(end<1-1e-8)gaps.push({from:end,to:1});
  return gaps;
}

/** Uses the existing UI city catalog; the cloud is never counted as a device access area. */
export function previewNodes(s:SimulationSetup):PreviewNode[] {
  const n=Number.isInteger(s.config.devices)&&s.config.devices>=1&&s.config.devices<=100?s.config.devices:0;
  const start=s.usingGeographic?'custom':s.usingCities?s.cityStart:s.config.cityPlacement;
  return [...FOG_CITIES.map((c,i)=>({...c,cloud:false,devices:start==='distributed'?
    Math.max(0,Math.floor((n+8-i)/9)):start===c.id?n:0})),
    {id:'Budapest_cloud',name:'Budapest',lat:47.5,lon:19.1,cloud:true,devices:0}];
}

/** Read-only projection of the form. Never calls buildConfig or changes a route / start city. */
export function createRoutePlan(s:SimulationSetup,previewOrigin=''):RoutePlan {
  const nodes=previewNodes(s),origins=nodes.filter(n=>n.devices>0);
  const origin=s.usingGeographic?undefined:s.usingCities?nodes.find(n=>n.id===s.cityStart):
    s.config.cityPlacement==='distributed'?(origins.find(n=>n.id===previewOrigin)??origins[0]):
    nodes.find(n=>n.id===s.config.cityPlacement);
  const radiusValue=s.config.cityCoverageKm;
  const radius=typeof radiusValue==='number'&&Number.isInteger(radiusValue)&&radiusValue>=1&&radiusValue<=100?radiusValue*1000:null;
  const speed=s.config.speed;
  const usableSpeed=typeof speed==='number'&&Number.isFinite(speed)&&speed>=.1&&speed<=50;
  let points:GeoPoint[]=[];
  if(s.usingGeographic) {
    if([s.geographicStart,...s.geographicWaypoints].every(validGeographicPoint))
      points=s.geographicRoute.map(p=>({lat:p[0],lon:p[1]}));
  } else if(s.usingCities) {
    const route=s.cityRoute.map(id=>nodes.find(n=>!n.cloud&&n.id===id));
    if(route.every(p=>!!p))points=route.map(p=>({lat:p!.lat,lon:p!.lon}));
  } else if(origin&&s.waypoints.every(p=>typeof p.east==='number'&&Number.isFinite(p.east)&&Math.abs(p.east)<=10000&&
    typeof p.north==='number'&&Number.isFinite(p.north)&&Math.abs(p.north)<=10000)) {
    points=s.coordinateRoute.map(p=>offsetPoint(origin,p[0],p[1]));
  }
  const plan:RoutePlan={points,nodes,origins,legs:[],originId:s.usingGeographic?'custom':origin?.id??'',
    groupSize:s.usingGeographic?s.config.devices:origin?.devices??0,
    metres:0,minutes:null,radius,gapMetres:0,intersected:[],valid:false};
  if(points.length<2||points.some((p,i)=>i>0&&geoDistance(points[i-1],p)<1))return plan;
  const intersected=new Set<string>();
  for(let i=1;i<points.length;i++) {
    const from=points[i-1],to=points[i],metres=legDistance(from,to);
    const covered:CoverageInterval[]=[];
    if(radius!==null)for(const node of nodes.filter(n=>!n.cloud)) {
      const interval=coverageInterval(from,to,node,radius);
      if(interval){covered.push(interval);intersected.add(node.id);}
    }
    const gaps=radius===null?[]:coverageGaps(covered);
    const gapMetres=gaps.reduce((sum,g)=>sum+legDistance(interpolate(from,to,g.from),interpolate(from,to,g.to)),0);
    plan.metres+=metres;plan.gapMetres+=gapMetres;
    const first=i===1?'Start':String(i-1),last=i===points.length-1&&geoDistance(points[0],to)<.01?'Start':String(i);
    plan.legs.push({from,to,metres,gaps,gapMetres,label:`${first} → ${last}`,
      arrivalMinutes:usableSpeed?plan.metres/speed/60:null});
  }
  plan.valid=plan.metres>=100;plan.minutes=usableSpeed?plan.metres/speed/60:null;
  plan.intersected=Array.from(intersected);
  return plan;
}

/** A single local metric projection for nodes, geodesic circle outlines and route alike.
 * Scale is approximate away from the origin latitude; all coverage tests use geodesic metres. */
export function projectPoint(p:GeoPoint,origin:GeoPoint):MapPoint {
  return {x:(p.lon-origin.lon)*RAD*EARTH*Math.cos(origin.lat*RAD),y:-(p.lat-origin.lat)*RAD*EARTH};
}
export function coverageOutline(node:GeoPoint,radius:number):GeoPoint[] {
  return Array.from({length:96},(_,i)=>destination(node,radius,i*360/96));
}

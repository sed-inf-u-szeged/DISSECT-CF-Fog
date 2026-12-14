import {CommonModule} from '@angular/common';
import {Component,DoCheck,Input} from '@angular/core';
import {SimulationSetup} from '../../shared/simulation-setup';
import {coverageOutline,createRoutePlan,GeoPoint,interpolate,MapPoint,projectPoint,RoutePlan} from '../../shared/route-preview';

@Component({selector:'app-simulation-route-preview',standalone:true,imports:[CommonModule],
  templateUrl:'./simulation-route-preview.component.html',
  styleUrls:['./simulation-route-preview.component.scss','./route-preview-map.scss','./route-preview-details.scss']})
export class SimulationRoutePreviewComponent implements DoCheck {
  @Input() setup!:SimulationSetup;
  plan!:RoutePlan;
  selectedOrigin='';
  view:'coverage'|'detail'|'network'|'custom'='coverage';
  camera={x:0,y:0,width:100000};
  nodes:Array<{id:string;name:string;cloud:boolean;devices:number;x:number;y:number;outline:string;visible:boolean}>=[];
  segments:Array<{path:string;gaps:string[];arrow:string}>=[];
  markers:Array<{x:number;y:number;label:string;start:boolean;end:boolean}>=[];
  scalePixels=100;
  scaleLabel='';
  private signature='';
  private geometrySignature='';
  private referenceSignature='';
  private drag?:{id:number;x:number;y:number;cameraX:number;cameraY:number};

  ngDoCheck():void {
    const s=this.setup;if(!s)return;
    const geometry=JSON.stringify([s.routeSource,s.routeEnd,s.cityStart,s.cityStops,s.waypoints,s.geographicStart,
      s.geographicWaypoints,s.config.cityPlacement,s.config.cityCoverageKm]);
    const reference=s.usingGeographic?s.referenceCity:'';
    const signature=JSON.stringify([geometry,reference,s.config.speed,s.config.devices,s.config.minutes,this.selectedOrigin]);
    if(signature===this.signature)return;
    const previousOrigin=this.plan?.originId;
    this.plan=createRoutePlan(s,this.selectedOrigin);
    if(geometry!==this.geometrySignature||previousOrigin!==this.plan.originId)this.fit('coverage');
    else if(reference!==this.referenceSignature&&reference)this.focusReference();
    else this.draw();
    this.signature=signature;this.geometrySignature=geometry;this.referenceSignature=reference;
  }
  get originName():string {return this.plan.nodes.find(n=>n.id===this.plan.originId)?.name??'';}
  get coveredNames():string {return this.plan.intersected.map(id=>this.plan.nodes.find(n=>n.id===id)!.name).join(', ');}
  get tooShort():boolean {return this.plan.valid&&this.plan.minutes!==null&&Number.isFinite(this.setup.config.minutes)&&
    this.setup.config.minutes>0&&this.plan.minutes>this.setup.config.minutes;}
  get visibleNodeCount():number {return this.nodes.filter(n=>n.visible).length;}
  get routeSequence():string {
    if(this.setup.usingCities)return this.setup.cityRoute.map(id=>this.setup.cityName(id)).join(' → ');
    const points=this.setup.usingGeographic?this.setup.geographicRoute:this.setup.coordinateRoute;
    return 'Start → '+points.slice(1).map((p,i)=>i===points.length-2&&p[0]===points[0][0]&&p[1]===points[0][1]?'Start':String(i+1)).join(' → ');
  }
  selectReference(id:string):void {if(this.setup.usingGeographic)this.setup.referenceCity=id;}
  focusReference():void {
    const centre=this.world(this.setup.referenceNode);
    this.camera={...centre,width:Math.max(500,(this.plan.radius??20000)*2*900/460*1.35)};
    this.view='custom';this.draw();
  }
  get origin():GeoPoint {return this.plan.points[0]??this.plan.nodes[0];}
  private world(p:GeoPoint):MapPoint {return projectPoint(p,this.origin);}
  private screen(p:GeoPoint):MapPoint {
    const w=this.world(p),scale=900/this.camera.width;
    return {x:450+(w.x-this.camera.x)*scale,y:230+(w.y-this.camera.y)*scale};
  }
  private path(points:GeoPoint[]):string {
    return points.map((p,i)=>{const q=this.screen(p);return `${i?'L':'M'}${q.x.toFixed(2)},${q.y.toFixed(2)}`;}).join(' ');
  }
  fit(view:'coverage'|'detail'|'network'):void {
    this.view=view;
    let points=this.plan.valid?this.plan.points.slice():[];
    const relevant=this.plan.nodes.filter(n=>view==='network'||this.plan.intersected.includes(n.id));
    if(view!=='detail')for(const node of relevant) {
      points.push(node);
      if(!node.cloud&&this.plan.radius!==null)points.push(...coverageOutline(node,this.plan.radius));
    }
    if(!points.length)points=this.plan.nodes.slice();
    const all=points.map(p=>this.world(p));
    const xs=all.map(p=>p.x),ys=all.map(p=>p.y);
    const minX=Math.min(...xs),maxX=Math.max(...xs),minY=Math.min(...ys),maxY=Math.max(...ys);
    this.camera={x:(minX+maxX)/2,y:(minY+maxY)/2,width:Math.max(500,(maxX-minX)*1.3,(maxY-minY)*900/460*1.35)};
    this.draw();
  }
  zoom(factor:number):void {this.camera.width=Math.max(100,Math.min(2000000,this.camera.width*factor));this.view='custom';this.draw();}
  key(event:KeyboardEvent):void {
    const step=this.camera.width*.1;
    if(event.key==='+'||event.key==='=')this.zoom(.75);
    else if(event.key==='-')this.zoom(1/.75);
    else if(event.key==='Home')this.fit('coverage');
    else if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)) {
      this.camera.x+=event.key==='ArrowRight'?step:event.key==='ArrowLeft'?-step:0;
      this.camera.y+=event.key==='ArrowDown'?step:event.key==='ArrowUp'?-step:0;
      this.view='custom';this.draw();
    }else return;
    event.preventDefault();
  }
  private pointer(event:PointerEvent):MapPoint {
    const svg=event.currentTarget as SVGSVGElement;
    const p=svg.createSVGPoint();p.x=event.clientX;p.y=event.clientY;
    const q=p.matrixTransform(svg.getScreenCTM()!.inverse());return {x:q.x,y:q.y};
  }
  startPan(event:PointerEvent):void {
    if(event.button!==0)return;
    if((event.target as Element).closest('.node'))return;
    const p=this.pointer(event);
    this.drag={id:event.pointerId,...p,cameraX:this.camera.x,cameraY:this.camera.y};
    (event.currentTarget as SVGSVGElement).setPointerCapture(event.pointerId);
  }
  pan(event:PointerEvent):void {
    if(!this.drag||this.drag.id!==event.pointerId)return;
    const p=this.pointer(event),ratio=this.camera.width/900;
    this.camera.x=this.drag.cameraX-(p.x-this.drag.x)*ratio;this.camera.y=this.drag.cameraY-(p.y-this.drag.y)*ratio;
    this.view='custom';this.draw();
  }
  stopPan():void {this.drag=undefined;}
  draw():void {
    if(!this.plan)return;
    this.nodes=this.plan.nodes.map(n=>({...n,...this.screen(n),
      outline:!n.cloud&&this.plan.radius!==null?this.path(coverageOutline(n,this.plan.radius))+' Z':'',
      visible:false}));
    this.nodes.forEach(n=>n.visible=n.x>25&&n.x<875&&n.y>35&&n.y<405);
    this.segments=this.plan.valid?this.plan.legs.map(leg=>{
      const tip=this.screen(interpolate(leg.from,leg.to,.42));
      const a=this.screen(leg.from),b=this.screen(leg.to),angle=Math.atan2(b.y-a.y,b.x-a.x);
      const wing=(sign:number)=>`${tip.x-6*Math.cos(angle)+sign*3*Math.sin(angle)},${tip.y-6*Math.sin(angle)-sign*3*Math.cos(angle)}`;
      return {path:this.path([leg.from,leg.to]),gaps:leg.gaps.map(g=>this.path([interpolate(leg.from,leg.to,g.from),interpolate(leg.from,leg.to,g.to)])),
        arrow:`M${wing(1)} L${tip.x},${tip.y} L${wing(-1)}`};
    }):[];
    const groups=new Map<string,{p:GeoPoint;labels:string[];start:boolean;end:boolean}>();
    if(this.plan.valid)this.plan.points.forEach((p,i)=>{
      const key=`${p.lat.toFixed(8)},${p.lon.toFixed(8)}`;
      const group=groups.get(key)??{p,labels:[],start:false,end:false};
      group.labels.push(i===0?'S':String(i));group.start ||= i===0;group.end ||= i===this.plan.points.length-1;
      groups.set(key,group);
    });
    this.markers=Array.from(groups.values()).map(g=>({...this.screen(g.p),start:g.start,end:g.end,
      label:g.labels.length>5?g.labels.slice(0,4).join(' / ')+' / …':g.labels.join(' / ')}));
    const target=this.camera.width*100/900,base=10**Math.floor(Math.log10(target));
    const metres=[1,2,5,10].map(n=>n*base).filter(n=>n<=target).pop()??base;
    this.scalePixels=metres/this.camera.width*900;
    this.scaleLabel='≈ '+(metres>=1000?`${metres/1000} km`:`${metres} m`);
  }
}

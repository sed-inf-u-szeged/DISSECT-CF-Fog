import {MobilityFrame, MobilityLoad, MobilityRun} from './MobilityRun';

export interface ResultChunk {id:number; seq:number; section:string; text:string; end:boolean;}
export interface ResultProgress {id:number; active:boolean; stage?:string; current?:number; total?:number; error?:string;}
interface Header {version:number; label:string; multi?:MobilityRun['multi']; deviceIds:number[]; frames:number; fields:string[]; names:string[];}
interface FrameBlock {values:Float64Array; fields:string[]; names:string[];}
// Only a few selected-frame detail rows need objects. Charts read the exact
// packed counters directly; this cache cannot grow to the whole recorded run.
const detailCache = new Map<PackedFrame, MobilityLoad[]>();
class PackedFrame implements MobilityFrame {
  constructor(private block:FrameBlock, private index:number, public time_ms:number, public sample_kind:string) {}
  value(name:string, field:string):number|undefined {
    const n=this.block.names.indexOf(name), k=this.block.fields.indexOf(field);
    if(n<0 || k<0)return undefined;
    const value=this.block.values[(this.index*this.block.names.length+n)*this.block.fields.length+k];
    return Number.isNaN(value) ? undefined : value;
  }
  get nodes():MobilityLoad[] {
    const old=detailCache.get(this);if(old)return old;
    const rows=this.block.names.map(node=>{
      const row:Record<string,number|string>={node,time_ms:this.time_ms,sample_kind:this.sample_kind};
      for(const field of this.block.fields){const value=this.value(node,field);if(value!==undefined)row[field]=value;}
      return row as unknown as MobilityLoad;
    });
    if(detailCache.size>=16)detailCache.delete(detailCache.keys().next().value!);
    detailCache.set(this,rows);return rows;
  }
}
export function nodeCounter(frame:MobilityFrame, name:string, field:keyof MobilityLoad):number|undefined {
  return frame instanceof PackedFrame ? frame.value(name,field) : frame.nodes.find(n=>n.node===name)?.[field] as number|undefined;
}

export class MobilityResultAssembler {
  private id=0;
  private sequence=0;
  private section='';
  private pieces:string[]=[];
  private header?:Header;
  private shared?:Pick<MobilityRun,'nodes'|'transfers'|'orchestration'>;
  private nodeLoad?:MobilityRun['nodeLoad'];
  private frames:MobilityFrame[]=[];
  private devices:{id:number;data:MobilityRun}[]=[];
  reset():void {
    this.id=0;this.sequence=0;this.section='';this.pieces=[];this.header=undefined;
    this.shared=undefined;this.nodeLoad=undefined;this.frames=[];this.devices=[];
  }
  accept(packet:ResultChunk):MobilityRun|undefined {
    if(!this.id)this.id=packet.id;
    if(packet.id!==this.id || packet.seq!==this.sequence+1)throw Error('Saved result transfer is out of order');
    this.sequence=packet.seq;
    if(packet.section==='finish') {
      const h=this.header;
      if(this.pieces.length || !h || !this.shared || this.frames.length!==h.frames || this.devices.length!==h.deviceIds.length)throw Error('Saved result transfer is incomplete');
      for(const device of this.devices)Object.assign(device.data,this.shared,{frames:this.frames});
      const run:MobilityRun={...this.devices[0].data,label:h.label};
      if(this.nodeLoad)run.nodeLoad=this.nodeLoad;
      if(h.multi){run.multi=h.multi;run.devices=this.devices;}
      this.reset();return run;
    }
    if(this.pieces.length && this.section!==packet.section)throw Error('Saved result section is incomplete');
    this.section=packet.section;this.pieces.push(packet.text);
    if(!packet.end)return undefined;
    const value=JSON.parse(this.pieces.join(''));this.pieces=[];
    if(packet.section==='header') {
      if(this.header || value.version!==1 || !value.deviceIds?.length || !value.names?.length || !value.fields?.length)throw Error('Unsupported saved result transfer');
      this.header=value;
    } else if(!this.header)throw Error('Missing saved result header');
    else if(packet.section==='shared')this.shared=value;
    else if(packet.section==='nodeLoad')this.nodeLoad=value??undefined;
    else if(packet.section==='frames') {
      const h=this.header;
      if(value.start!==this.frames.length || value.times.length!==value.kinds.length || value.values.length!==value.times.length*h.names.length*h.fields.length)throw Error('Incomplete node history');
      const block:FrameBlock={fields:h.fields,names:h.names,values:Float64Array.from(value.values,(v:number|null)=>v===null?NaN:v)};
      value.times.forEach((time:number,i:number)=>this.frames.push(new PackedFrame(block,i,time,value.kinds[i])));
    } else if(packet.section==='device') {
      if(value.id!==this.header.deviceIds[this.devices.length])throw Error('Device results are out of order');
      this.devices.push(value);
    } else throw Error('Unknown saved result section');
    return undefined;
  }
}

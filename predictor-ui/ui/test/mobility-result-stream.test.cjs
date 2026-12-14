'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {build,readMobilityRun}=require('../mobility-results');
const {fixture}=require('./mobility-fixture.cjs');
const {writeFixture}=require('./mobility-multi-fixture.cjs');
const {streamRun,CHUNK_CHARS}=require('../mobility-result-stream');
const Module=require('node:module'), ts=require('typescript');
const decoderFile=path.resolve(__dirname,'../src/app/shared/mobility-result-stream.ts');
const decoder=new Module(decoderFile);decoder._compile(ts.transpileModule(fs.readFileSync(decoderFile,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,decoderFile);
const {MobilityResultAssembler,nodeCounter}=decoder.exports;
const {MobilityResultLoader}=require('../mobility-result-loader');
async function roundtrip(source){const a=new MobilityResultAssembler();let result,packets=0;await streamRun(source,p=>{assert.ok(p.text.length<=CHUNK_CHARS);packets++;result=a.accept({...p,id:1})||result;return Promise.resolve();});assert.ok(packets>2);return result;}
const json=value=>JSON.parse(JSON.stringify(value));
const plain=frame=>({time_ms:frame.time_ms,sample_kind:frame.sample_kind,nodes:frame.nodes});
test('single-device stream preserves every frame and prediction; missing bytes stay missing',async()=>{
 const source=build(fixture(),'single');const result=await roundtrip(source);
 assert.deepEqual(json({...result,frames:result.frames.map(plain)}),json(source));
 for(const frame of result.frames)for(const node of frame.nodes)assert.equal(nodeCounter(frame,node.node,'waiting_assignment_bytes'),node.waiting_assignment_bytes);
 assert.equal(result.frames[0].nodes[0].running_task_bytes,undefined);
});
test('multi-device stream shares node history exactly once and preserves per-device data',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'stream-multi-'));
 try {writeFixture(root,3);const source=readMobilityRun(root),result=await roundtrip(source);
  assert.deepEqual(result.frames.map(plain),source.frames);
  assert.deepEqual(result.multi,source.multi);assert.equal(result.label,source.label);
  for(let i=0;i<3;i++){assert.equal(result.devices[i].data.frames,result.frames);assert.equal(result.devices[i].data.nodes,result.nodes);
   assert.deepEqual(json({...result.devices[i].data,frames:source.frames}),json(source.devices[i].data));}
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('counter packing preserves integer precision, zero and optional fields',async()=>{
 const source=build(fixture(),'numbers');const row=source.frames[0].nodes[0];row.running_task_bytes=Number.MAX_SAFE_INTEGER;row.completed_task_bytes=0;
 for(const frame of source.frames.slice(1))for(const node of frame.nodes){node.running_task_bytes=undefined;node.completed_task_bytes=undefined;}
 const result=await roundtrip(source);assert.equal(result.frames[0].nodes[0].running_task_bytes,Number.MAX_SAFE_INTEGER);
 assert.equal(result.frames[0].nodes[0].completed_task_bytes,0);assert.equal(result.frames[1].nodes[0].running_task_bytes,undefined);
});
test('incomplete and reordered transfers cannot publish a run',()=>{
 const a=new MobilityResultAssembler();assert.throws(()=>a.accept({id:1,seq:2,section:'finish'}),/order/);
 a.reset();assert.throws(()=>a.accept({id:2,seq:1,section:'finish'}),/incomplete/);
});
test('real worker is backpressured until page ACK, closes, and can reopen',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'loader-'));writeFixture(root,2);
 let assembler=new MobilityResultAssembler(),result,paused,checks=0;
 const loader=new MobilityResultLoader({send:(name,p)=>{if(name==='mobility-result-chunk'){
  result=assembler.accept(p)||result;
  if(!paused){paused=p;return;}
  setImmediate(()=>loader.acknowledge(p));
 }}});
 try{
  const promise=loader.load(root,{verifyNodeLoad:v=>{checks++;assert.equal(v,undefined);}});
  await new Promise(resolve=>{const timer=setInterval(()=>{if(paused){clearInterval(timer);resolve();}},10);});
  assert.equal(loader.pending.seq,1);assert.equal(loader.acknowledge({...paused,id:999}),false);
  await new Promise(resolve=>setTimeout(resolve,20));assert.equal(loader.pending.seq,1);
  loader.acknowledge(paused);await promise;
  assert.equal(checks,1);assert.equal(result.devices.length,2);assert.equal(loader.active,false);
  assembler=new MobilityResultAssembler();await loader.load(root);assert.equal(loader.active,false);
 }finally{loader.cancel();fs.rmSync(root,{recursive:true,force:true});}
});
test('worker errors and page errors reject cleanly and preserve original files',async()=>{
 const loader=new MobilityResultLoader({send:(name,p)=>{if(name==='mobility-result-chunk')setImmediate(()=>loader.acknowledge({...p,error:'render failed'}));}});
 await assert.rejects(loader.load('/missing/saved/run'),/missing|directory|ENOENT/i);assert.equal(loader.active,false);
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'loader-error-'));try{writeFixture(root,1);const original=fs.readFileSync(path.join(root,'multi-device.json'));
  await assert.rejects(loader.load(root),/render failed/);assert.equal(loader.active,false);assert.deepEqual(fs.readFileSync(path.join(root,'multi-device.json')),original);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('live parity rejection and cancellation cannot deliver finished run',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'loader-parity-'));writeFixture(root,1);let finished=false;
 const loader=new MobilityResultLoader({send:(name,p)=>{if(name==='mobility-result-chunk'){if(p.section==='finish')finished=true;setImmediate(()=>loader.acknowledge(p));}}});
 try{await assert.rejects(loader.load(root,{verifyNodeLoad:()=>{throw Error('parity mismatch');}}),/parity mismatch/);assert.equal(finished,false);
  const p=loader.load(root);loader.cancel();await assert.rejects(p,/cancelled/);assert.equal(loader.active,false);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('node-load forecasts and whole-run orchestration survive shared transport',async()=>{
 const source=build(fixture(),'shared-data');
 const texts=require('./node-load-fixture.cjs').fixture('shared-data',351);
 source.nodeLoad=require('../node-load-results').readNodeLoad(name=>texts[name],name=>name in texts,require('../mobility-results').csv,'shared-data',source.nodes.map(n=>n.name));
 source.orchestration={broker_policy:'reactive',energy_joules:1.5,leases_granted:0};
 const result=await roundtrip(source);assert.deepEqual(json(result.nodeLoad),json(source.nodeLoad));assert.deepEqual(result.orchestration,source.orchestration);
 assert.equal(result.nodeLoad.nodes.length,2);
});

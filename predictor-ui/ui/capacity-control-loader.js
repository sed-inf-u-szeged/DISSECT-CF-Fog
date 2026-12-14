'use strict';
const path=require('node:path');
const {Worker}=require('node:worker_threads');
// One worker per open result. Keep only the newest waiting scrub request.
class CapacityControlLoader {
  constructor(options={}) { this.makeWorker=options.makeWorker??((file,opts)=>new Worker(file,opts)); this.serial=0; }
  reset(directory=null) {
    const worker=this.worker; this.worker=null; this.directory=directory;
    clearTimeout(this.timeout);
    for(const job of [this.active,this.pending])job?.resolve({recordingStatus:'SUPERSEDED'});
    this.active=null;this.pending=null;
    if(worker)worker.terminate();
  }
  query(request) {
    if(!this.directory)return Promise.resolve({recordingStatus:'NOT_RECORDED'});
    if(!request || typeof request.runId!=='string' || request.runId.length>1024 || typeof request.nodeId!=='string'
      || request.nodeId.length>1024 || !Number.isSafeInteger(request.cutoffMs) || request.cutoffMs<0
      || !Number.isSafeInteger(request.historyMs) || request.historyMs<0)
      return Promise.reject(new Error('Invalid node control request'));
    return new Promise((resolve,reject)=>{
      const job={id:++this.serial,request,resolve,reject};
      if(this.active) {this.pending?.resolve({recordingStatus:'SUPERSEDED'}); this.pending=job;}
      else this.start(job);
    });
  }
  start(job) {
    this.active=job;
    if(!this.worker) {
      let worker;
      try { worker=this.makeWorker(path.join(__dirname,'capacity-control-worker.js'),{workerData:{directory:this.directory}}); }
      catch(error) { this.active=null;job.reject(error);return; }
      this.worker=worker;
      worker.on('message',message=>{
        if(this.worker!==worker || this.active?.id!==message.id)return;
        clearTimeout(this.timeout); const current=this.active;this.active=null;
        if(message.error)current.reject(new Error(message.error)); else current.resolve(message.data);
        if(this.pending) {const next=this.pending;this.pending=null;this.start(next);}
      });
      const fail=error=>{
        if(this.worker!==worker)return;
        const active=this.active,pending=this.pending; this.active=null;this.pending=null;this.worker=null;
        clearTimeout(this.timeout);active?.reject(error);pending?.reject(error);worker.terminate();
      };
      worker.on('error',fail);
      worker.on('exit',code=>fail(new Error('Node control reader stopped ('+code+')')));
    }
    this.timeout=setTimeout(()=>{
      const active=this.active,pending=this.pending;
      this.active=null;this.pending=null;this.reset(this.directory);
      const error=new Error('Node control recording took too long to open; retry after checking the result files');
      active?.reject(error);pending?.reject(error);
    },120000);
    try { this.worker.postMessage({id:job.id,request:job.request}); }
    catch (error) { const pending=this.pending;this.active=null;this.pending=null;this.reset(this.directory);job.reject(error);pending?.reject(error); }
  }
}
module.exports={CapacityControlLoader};

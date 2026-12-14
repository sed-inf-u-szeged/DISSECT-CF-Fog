'use strict';
const {parentPort,workerData}=require('node:worker_threads');
const {CapacityControlSession}=require('./capacity-control-session');
let session;
parentPort.on('message',({id,request})=>{
  try {
    if(!session)session=new CapacityControlSession(workerData.directory,request.runId);
    parentPort.postMessage({id,data:session.query(request)});
  } catch(error) { session=null; parentPort.postMessage({id,error:error.message}); }
});

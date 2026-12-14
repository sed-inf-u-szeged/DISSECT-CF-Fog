const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {PassThrough, Writable} = require('node:stream');
const {MobilityJob} = require('../mobility-job');

function setup(t) {
  const session=fs.mkdtempSync(path.join(os.tmpdir(),'mobility-progress-'));
  t.after(()=>fs.rmSync(session,{recursive:true,force:true}));
  const job=new MobilityJob({root:session,onStatus(){},onLive(){},onComplete(){throw Error('must not load failed results');}});
  job.state={id:'test',session,stage:'PREPARING',active:true};
  fs.writeFileSync(path.join(session,'progress.json'),JSON.stringify({stage:'PREPARING'}));
  return {job,session};
}

test('stale PREPARING status shows the original Windows error from launch diagnostics', async t=>{
  const {job,session}=setup(t);
  fs.writeFileSync(path.join(session,'launcher.log'),'Traceback (most recent call last):\nPermissionError: [WinError 5] 拒绝访问 progress.tmp -> progress.json\n','utf8');
  fs.writeFileSync(path.join(session,'runner.log'),'MOBILITY_MULTI_DEVICE_FAILED: [WinError 5] progress.json\n');
  await assert.rejects(job.finish('test',1),error=>/WinError 5/.test(error.message)&&/拒绝访问/.test(error.message)&&/launcher.log/.test(error.message));
});

test('explicit recorded failure remains the primary error', async t=>{
  const {job,session}=setup(t);
  fs.writeFileSync(path.join(session,'progress.json'),JSON.stringify({stage:'FAILED',error:'PRIMARY_MODEL_FAILURE'}));
  fs.writeFileSync(path.join(session,'launcher.log'),'PermissionError: secondary reporting failure');
  await assert.rejects(job.finish('test',1),{message:'PRIMARY_MODEL_FAILURE'});
});

test('missing logs still produce usable paths and exit status', async t=>{
  const {job}=setup(t);
  await assert.rejects(job.finish('test',1),error=>/exit 1/.test(error.message)&&/launcher.log/.test(error.message)&&/runner.log/.test(error.message));
});

test('large logs use a bounded tail and preserve the final failure', async t=>{
  const {job,session}=setup(t);
  fs.writeFileSync(path.join(session,'launcher.log'),'x'.repeat(2*1024*1024)+'\nRuntimeError: FINAL_FAILURE\n');
  const message=await job.failureMessage(1);
  assert.match(message,/FINAL_FAILURE/);
  assert.ok(message.length<4000);
});

test('cancellation does not turn into a launch diagnostic failure', async t=>{
  const {job}=setup(t);
  await job.finish('test',130);
  assert.equal(job.state.stage,'CANCELLED');
  assert.equal(job.state.active,false);
});

test('process exit waits for buffered diagnostics before displaying the failure', async t=>{
  const {session}=setup(t);
  const child=new EventEmitter();
  child.stdout=new PassThrough(); child.stderr=new PassThrough();
  t.mock.method(fs,'createWriteStream',file=>new Writable({
    write(chunk,encoding,callback) {
      setTimeout(()=>{fs.appendFileSync(file,chunk); callback();},30);
    }
  }));
  let completed;
  const done=new Promise(resolve=>{completed=resolve;});
  const job=new MobilityJob({root:session,onLive(){},onComplete(){throw Error('must not load failed results');},
    onStatus(state){if(state.stage==='FAILED') completed(state);},spawnProcess:()=>child});
  t.after(()=>job.stopTimer());
  job.start({config:{strategy:'nomadic'}});
  child.stderr.write('PermissionError: [WinError 5] BUFFERED_FAILURE\n');
  child.emit('close',1);
  const state=await done;
  assert.match(state.error,/BUFFERED_FAILURE/);
  assert.equal(state.active,false);
});

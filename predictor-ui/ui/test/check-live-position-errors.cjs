'use strict';
// Compare one actual simulator live journal with its independently verified exports.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {LiveJournal}=require('../mobility-job');
const {readMobilityRun}=require('../mobility-results');

async function checkLivePositionErrors(file,directory) {
  const journal=new LiveJournal();let offset;
  do {offset=journal.offset;await journal.read(file);} while(journal.offset!==offset);
  assert.equal(journal.pending,'');
  const run=readMobilityRun(directory),temp=fs.mkdtempSync(path.join(os.tmpdir(),'live-position-check-'));
  let largestDifference=0,checks=0;
  try {
    const bundle=path.join(temp,'logic.cjs');
    require('esbuild').buildSync({stdin:{contents:"export * from './src/app/shared/position-errors';",resolveDir:path.resolve(__dirname,'..')},
      outfile:bundle,bundle:true,platform:'node',format:'cjs'});
    const {LivePositionErrors,positionErrorView}=require(bundle),cache=new LivePositionErrors();
    for(const event of journal.history)cache.accept(event);
    const identity=p=>[p.model,p.model_version,p.origin_ms,p.target_ms].join('|');
    const equalRows=(live,saved)=>{
      const expected=new Map(saved.map(p=>[identity(p),p]));assert.equal(live.length,expected.size);
      for(const point of live){
        const other=expected.get(identity(point));assert.ok(other,identity(point));
        const difference=Math.abs(point.position_error_m-other.position_error_m);
        largestDifference=Math.max(largestDifference,difference);assert.ok(difference<1e-6,identity(point)+' error differs');
      }
      checks++;
    };
    let candidateForecasts=0;
    for(const e of journal.history.filter(e=>e.type==='FRAME')) {
      for(const p of e.lifecycle?.evaluations??[])assert.ok(p.target_ms<=e.time_ms);
      if(e.lifecycle?.candidate_forecast){candidateForecasts++;assert.equal(e.lifecycle.candidate_forecast.origin_ms,e.time_ms);assert.equal(e.lifecycle.candidate_forecast.target_ms,e.time_ms+60000);}
    }
    const devices=run.devices??[{id:0,data:run}];
    for(const {id,data} of devices){
      const rows=cache.rows(id),comparisons=[...data.learning.evaluations,...(data.comparison?.evaluations??[])];
      const chart=[...data.baselines.evaluations,...comparisons.filter(p=>!['HoldPosition','ConstantVelocity'].includes(p.model))];
      equalRows(rows.chart,chart);equalRows(rows.comparison,comparisons);
      const methods=['HoldPosition','ConstantVelocity','LSTM',...(data.comparison?.methods??[])];
      for(const minutes of [0,40,41,80,104,140,150]){
        const t=minutes*60000,live=positionErrorView(rows.chart,rows.comparison,methods,t),saved=positionErrorView(chart,comparisons,methods,t);
        equalRows(live.rows,saved.rows);assert.equal(live.shared,saved.shared);
        for(let i=0;i<methods.length;i++){
          assert.equal(live.stats[i].count,saved.stats[i].count);
          for(const metric of ['mean','rmse']) {
            if(live.stats[i][metric]===null)assert.equal(saved.stats[i][metric],null);
            else assert.ok(Math.abs(live.stats[i][metric]-saved.stats[i][metric])<1e-6);
          }
        }
      }
    }
    assert.ok(candidateForecasts>0);
    return {status:'PASSED',devices:devices.length,journal_records:journal.history.length,history_comparisons:checks,
      candidate_forecasts:candidateForecasts,max_error_difference_m:largestDifference};
  } finally {fs.rmSync(temp,{recursive:true,force:true});}
}
module.exports={checkLivePositionErrors};
if(require.main===module)checkLivePositionErrors(process.argv[2],process.argv[3]).then(r=>console.log(JSON.stringify(r,null,2))).catch(e=>{console.error(e);process.exitCode=1;});

'use strict';
// Component state tests only. The production build separately checks Angular templates.
const fs=require('node:fs'),path=require('node:path'),{pathToFileURL}=require('node:url');
async function main(){
  const root=path.resolve(__dirname,'..'),temp=fs.mkdtempSync(path.join(root,'.node-control-test-'));
  try{
    const core=require('jasmine-core'),jasmine=core.core(core),env=jasmine.getEnv();
    Object.assign(globalThis,core.interface(jasmine,env));env.configure({random:false});
    let count=0,failed=0;
    env.addReporter({specDone:r=>{count++;if(r.status!=='passed'){failed++;console.error(r.fullName,r.failedExpectations);}},
      jasmineDone:r=>{console.log(JSON.stringify({status:r.overallStatus,count,failed}));if(r.overallStatus!=='passed')process.exitCode=1;}});
    const out=path.join(temp,'spec.mjs');
    require('esbuild').buildSync({stdin:{contents:"import './src/app/components/node-control/node-control.component.spec.ts';",resolveDir:root},
      outfile:out,bundle:true,platform:'node',format:'esm',packages:'external',tsconfig:path.join(root,'tsconfig.json')});
    await import('@angular/compiler');await import(pathToFileURL(out).href);await env.execute();
  }finally{fs.rmSync(temp,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e);process.exitCode=1;});

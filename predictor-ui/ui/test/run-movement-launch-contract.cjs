'use strict';
// Real UI config builder -> Python validator -> numeric simulator properties.
const fs=require('fs'),path=require('path'),cp=require('child_process');
const root=path.resolve(__dirname,'..'),temp=fs.mkdtempSync(path.join(root,'.movement-launch-'));
try {
 const out=path.join(temp,'cases.cjs');
 require('esbuild').buildSync({stdin:{contents:`
 import {SimulationSetup,FOG_CITIES} from './src/app/shared/simulation-setup';
 export const cases=[];
 for(const style of ['smooth','balanced','varied']) for(const devices of [1,9,100]) {
  const n=new SimulationSetup();n.movementStyle=style;n.config.devices=devices;cases.push(n.buildConfig());
 }

 for(const cityPlacement of ['distributed',...FOG_CITIES.map(c=>c.id)]) for(const devices of [1,2,9,100]) {
  const s=new SimulationSetup();s.strategy='random-walk';
  Object.assign(s.config,{cityPlacement,devices,capacityControl:true});cases.push(s.buildConfig());
 }
 const s=new SimulationSetup();s.strategy='random-walk';s.config.movementRangeMode='custom';
 s.config.radius=75000;s.config.cityCoverageKm=20;cases.push(s.buildConfig());
 delete s.config.movementRangeMode;s.config.radius=800;cases.push(s.buildConfig());
 s.strategy='nomadic';s.routeSource='geographic';cases.push(s.buildConfig());
 const models=new SimulationSetup();models.strategy='random-walk';
 for(const family of models.loadModels)models.loadModelEnabled[family]=true;
 for(const mobility of models.mobilityControlChoices)for(const workload of models.loadControlChoices){
  models.controlMobilityModel=mobility;models.controlLoadModel=workload;cases.push(models.buildConfig());
 }
 models.config.capacityControl=false;cases.push(models.buildConfig());
 `,resolveDir:root},outfile:out,bundle:true,platform:'node',format:'cjs',tsconfig:path.join(root,'tsconfig.json')});
 const {cases}=require(out);
 const script=`import json,sys
from run_mobility_ui import validate_config,scenario_text
cases=json.load(sys.stdin)
for i,original in enumerate(cases):
 cfg=validate_config(original)
 assert cfg['cityCoverageKm']==original['cityCoverageKm'], (i,'coverage changed')
 assert cfg['capacityControl']==original['capacityControl'], (i,'control changed')
 assert cfg['controlMobilityModel']==original.get('controlMobilityModel','legacy'), (i,'mobility preference changed')
 assert cfg['controlLoadModel']==original.get('controlLoadModel','legacy'), (i,'load preference changed')
 assert cfg['models']==original['models'] and cfg['loadModels']==original['loadModels'], (i,'enabled families changed')
 props=dict(line.split('=',1) for line in scenario_text(cfg).splitlines() if '=' in line and not line.startswith('#'))
 assert float(props['city_coverage_km'])==cfg['cityCoverageKm']
 if cfg['strategy']=='random-walk':
  assert cfg['radius']==original['radius'], (i,'UI and backend radius disagree')
  assert float(props['radius_m'])==original['radius'], (i,'simulator units disagree')
 elif cfg['strategy']=='random-city':
  assert props['mobility_strategy']=='random_city' and props['movement_style']==cfg['movementStyle']
  assert float(props['speed_min_m_s'])==cfg['speedMin'] and float(props['speed_max_m_s'])==cfg['speedMax']
  assert 'radius_m' not in props and 'waypoints_m' not in props and 'start_latitude_deg' not in props
 else:
  assert 'radius_m' not in props and 'movementRangeMode' not in cfg
 assert validate_config(json.loads(json.dumps(cfg)))==cfg, (i,'effective config roundtrip')
print('MOVEMENT_LAUNCH_CONTRACT_OK: '+str(len(cases))+' UI -> Python -> scenario cases')
`;
 const result=cp.spawnSync(process.argv[2]||'python',['-c',script],{
  cwd:path.resolve(root,'../scripts/mobility'),input:JSON.stringify(cases),encoding:'utf8'});
 if(result.stdout)process.stdout.write(result.stdout);
 if(result.stderr)process.stderr.write(result.stderr);
 if(result.error)throw result.error;
 if(result.status!==0)throw Error('Movement launch contract failed: '+result.status);
} finally {fs.rmSync(temp,{recursive:true,force:true});}

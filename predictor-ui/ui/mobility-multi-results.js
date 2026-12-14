'use strict';
const fs = require('fs');
const path = require('path');
const {StringDecoder} = require('node:string_decoder');
// A bounded multi-device budget, not a per-device copy of shared CSV data.
const BUNDLE_LIMIT=2*1024*1024*1024;
const TEXT_LIMIT=256*1024*1024;
function check(ok, message) { if (!ok) throw new Error('Multi-device results: ' + message); }

function readMultiMobilityRun(root, build, required, learning, csv) {
  let bytes = 0;
  const canonical = fs.realpathSync(root);
  const counted=new Set();
  function locate(relative) {
    const file = path.join(root, relative);
    check(fs.existsSync(file) && fs.statSync(file).isFile(), 'missing ' + relative);
    const resolved = fs.realpathSync(file);
    check(resolved.startsWith(canonical + path.sep), 'file leaves the selected run');
    const size=fs.statSync(file).size;
    if(!counted.has(relative)){bytes+=size;counted.add(relative);}
    check(bytes<=BUNDLE_LIMIT,'display bundle exceeds 2 GiB at '+relative);
    return {file,size};
  }
  function read(relative){
    const {file,size}=locate(relative);
    check(size<=TEXT_LIMIT,'individual text file exceeds 256 MiB: '+relative);
    return fs.readFileSync(file,'utf8');
  }
  function* chunks(relative){
    const {file}=locate(relative),fd=fs.openSync(file,'r'),decoder=new StringDecoder('utf8');
    try{
      const buffer=Buffer.allocUnsafe(256*1024);let size;
      while((size=fs.readSync(fd,buffer,0,buffer.length,null))>0)yield decoder.write(buffer.subarray(0,size));
      const tail=decoder.end();if(tail)yield tail;
    }finally{fs.closeSync(fd);}
  }
  const manifest = JSON.parse(read('multi-device.json'));
  check(manifest.schema_version === 1 && manifest.status === 'COMPLETE'
    && typeof manifest.run_id === 'string' && manifest.run_id && manifest.connection_control === false
    && Number.isInteger(manifest.device_count) && manifest.device_count >= 1 && manifest.device_count <= 100
    && Number.isInteger(manifest.expected_observations_per_device) && manifest.expected_observations_per_device >= 105
    && Array.isArray(manifest.devices) && manifest.devices.length === manifest.device_count, 'incomplete manifest');
  const propertyRows = read('run.properties').replace(/^\uFEFF/, '').split(/\r?\n/).filter(s => s.includes('='));
  const properties = Object.fromEntries(propertyRows.map(s => [s.slice(0, s.indexOf('=')), s.slice(s.indexOf('=') + 1)]));
  check(Number(properties.device_count) === manifest.device_count && properties.load_scope === 'ALL_DEVICES', 'global device count or load scope differs');
  const shared = Object.fromEntries(['offload_events.csv'].map(name => [name, read(name)]));
  if(fs.existsSync(path.join(root,'node_topology.json'))) shared['node_topology.json']=read('node_topology.json');
  if(properties.infrastructure==='hungary-cities') {
    check(properties.run_id===manifest.run_id && !!shared['node_topology.json'], 'city run identity or topology is missing');
  }
  const devices = [];
  let generated = 0, uploaded = 0, issued = 0, matched = 0;
  let first;
  for (const [i, entry] of manifest.devices.entries()) {
    const id = String(i);
    check(entry.device_id === id && entry.path === 'devices/' + id, 'duplicate, unordered or unsafe device entry');
    const texts = {...shared};
    for (const name of new Set([...required, ...learning.files])) {
      if (name!=='node_load.csv'&&!(name in texts)) texts[name] = read(entry.path + '/' + name);
    }
    if(fs.existsSync(path.join(root,entry.path,'device_data.csv')))texts['device_data.csv']=read(entry.path+'/device_data.csv');
    const comparison = require('./mobility-comparison-results');
    if (comparison.files.some(name => fs.existsSync(path.join(root,entry.path,name)))) {
      for (const name of comparison.files) texts[name] = read(entry.path + '/' + name);
    }
    const baselines = require('./mobility-baseline-results');
    if (baselines.markers.some(name=>fs.existsSync(path.join(root,entry.path,name)))) {
      for (const name of baselines.files) if (!(name in texts)) texts[name]=read(entry.path+'/'+name);
    }
    const data = build(texts, path.basename(root) + ' / Device ' + id, {sharedFrames:true,sharedRun:first,nodeLoadChunks:first?undefined:chunks('node_load.csv')});
    check(data.observations.every(r => r.device_id === i) && data.learning?.device_id === i
      && data.learning.run_id === manifest.run_id && data.learning.samples.length === manifest.expected_observations_per_device,
    'device identity or sample count differs: ' + id);
    for (const key of Object.keys(properties).filter(k => !['issued', 'matched'].includes(k))) {
      check(data.props[key] === properties[key], 'shared run metadata differs: ' + key);
    }
    check(data.props.device_id === id, 'device metadata differs');
    if (!first) first = data;
    else {
      check(JSON.stringify(data.comparison?.methods) === JSON.stringify(first.comparison?.methods), 'comparison model selection differs across devices');
      // Shared load data is validated above, then retained only once in the UI payload.
      data.frames = first.frames; data.transfers = first.transfers; data.nodes = first.nodes;
    }
    generated += Number(data.props.device_generated_bytes);
    uploaded += Number(data.props.device_uploaded_bytes);
    issued += data.predictions.length; matched += data.evaluations.length;
    devices.push({id: i, data});
  }
  for (const [key, value] of Object.entries({generated_bytes:generated, upload_completed_bytes:uploaded, issued, matched})) {
    check(Number.isSafeInteger(value) && value >= 0 && value === manifest[key] && value === Number(properties[key]), 'aggregate count differs: ' + key);
  }
  const allObservationTimes = new Set(devices.flatMap(d => d.data.observations.map(o => o.time_ms)));
  check(first.frames.filter(f => f.sample_kind === 'OBSERVATION').every(f => allObservationTimes.has(f.time_ms)), 'load frame has no device observation');
  for (const frame of first.frames) {
    const counter = frame.nodes[0], total = key => frame.nodes.reduce((sum, n) => sum + n[key], 0);
    check(total('device_upload_completed_bytes_derived') === counter.device_upload_completed_bytes_total
      && total('net_received_counter_bytes') + counter.offload_in_flight_bytes_total === counter.device_upload_completed_bytes_total
      && counter.device_generated_bytes >= counter.device_upload_completed_bytes_total,
    'global byte conservation failed at ' + frame.time_ms);
  }
  const nodeLoad = require('./node-load-results').readNodeLoad(read,
    name => fs.existsSync(path.join(root, name)), csv, manifest.run_id, first.nodes.map(n => n.name));
  let orchestration;
  if (properties.broker_policy !== undefined) {
    orchestration = JSON.parse(read('broker_orchestration_summary.json'));
    check(orchestration.schema_version === 1 && orchestration.status === 'COMPLETE'
      && orchestration.run_id === manifest.run_id && orchestration.broker_policy === properties.broker_policy
      && ['reactive','cv-prewarm'].includes(orchestration.broker_policy)
      && orchestration.broker_control === (properties.broker_policy === 'cv-prewarm')
      && orchestration.association_control === false && orchestration.offload_control === false
      && Number.isFinite(orchestration.energy_joules) && orchestration.energy_joules >= 0
      && Number.isFinite(orchestration.disconnected_ms) && orchestration.disconnected_ms >= 0
      && orchestration.uploaded_bytes === manifest.upload_completed_bytes, 'invalid broker readiness results');
    for (const entry of devices) entry.data.orchestration=orchestration;
  }
  return {...first, label: path.basename(root), devices, multi: manifest, nodeLoad, orchestration};
}
module.exports = {readMultiMobilityRun};

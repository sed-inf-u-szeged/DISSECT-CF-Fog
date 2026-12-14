'use strict';
// Wire format: one acknowledged string chunk at a time. Shared histories are sent
// once, independently of the number of devices. No full run crosses Electron IPC.
const CHUNK_CHARS = 128 * 1024;
const FRAME_BATCH = 128;
const SHARED = ['frames', 'nodes', 'transfers', 'nodeLoad', 'orchestration', 'devices', 'multi'];
function deviceData(run) {
  return Object.fromEntries(Object.entries(run).filter(([key]) => !SHARED.includes(key)));
}
async function streamRun(run, emit, progress = () => {}) {
  let seq = 0;
  async function part(section, value) {
    const text = JSON.stringify(value);
    for (let offset = 0; offset < text.length; offset += CHUNK_CHARS) {
      await emit({seq: ++seq, section, text: text.slice(offset, offset + CHUNK_CHARS),
        end: offset + CHUNK_CHARS >= text.length});
    }
  }
  const devices = run.devices || [{id: run.observations[0].device_id, data: run}];
  const fields = Object.keys(run.frames[0].nodes[0]).filter(key => !['time_ms', 'sample_kind', 'node'].includes(key));
  const names = run.frames[0].nodes.map(node => node.node);
  await part('header', {version: 1, label: run.label, multi: run.multi, deviceIds: devices.map(d => d.id),
    frames: run.frames.length, fields, names});
  await part('shared', {nodes: run.nodes, transfers: run.transfers, orchestration: run.orchestration});
  // Kept separate so the live-run verifier can check parity before publication.
  await part('nodeLoad', run.nodeLoad ?? null);
  for (let start = 0; start < run.frames.length; start += FRAME_BATCH) {
    const frames = run.frames.slice(start, start + FRAME_BATCH);
    const values = [];
    for (const frame of frames) {
      for (const name of names) {
        const node = frame.nodes.find(n => n.node === name);
        if (!node) throw Error('Missing node while preparing result display: ' + name);
        for (const field of fields) {
          const value = node[field];
          if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
            throw Error('Unsupported node counter: ' + field);
          }
          values.push(value ?? null);
        }
      }
    }
    await part('frames', {start, times: frames.map(f => f.time_ms), kinds: frames.map(f => f.sample_kind), values});
    if (start % (FRAME_BATCH * 16) === 0) progress('Loading node history', Math.min(start + frames.length, run.frames.length), run.frames.length);
  }
  for (let i = 0; i < devices.length; i++) {
    if (devices[i].data.frames !== run.frames) throw Error('Device does not share the validated node history');
    await part('device', {id: devices[i].id, data: deviceData(devices[i].data)});
    progress('Loading devices', i + 1, devices.length);
  }
  await emit({seq: ++seq, section: 'finish', text: '', end: true});
}
module.exports = {streamRun, CHUNK_CHARS};

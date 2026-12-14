'use strict';
const {parentPort, workerData} = require('node:worker_threads');
const {streamRun} = require('./mobility-result-stream');
let pending;
parentPort.on('message', message => {
  if (pending && message.ack === pending.seq) { const resolve = pending.resolve; pending = undefined; resolve(); }
});
async function main() {
  try {
    const run = require('./mobility-results').readMobilityRun(workerData.directory);
    parentPort.postMessage({type: 'progress', stage: 'Preparing saved results'});
    await streamRun(run, packet => new Promise(resolve => {
      pending = {seq: packet.seq, resolve};
      parentPort.postMessage({type: 'chunk', ...packet});
    }), (stage, current, total) => parentPort.postMessage({type: 'progress', stage, current, total}));
    parentPort.postMessage({type: 'done'});
  } catch (error) {
    parentPort.postMessage({type: 'error', error: error.stack || error.message});
  } finally { parentPort.close(); }
}
main();

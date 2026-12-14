'use strict';
const {Worker} = require('node:worker_threads');
const path = require('node:path');
const {CHUNK_CHARS} = require('./mobility-result-stream');
class MobilityResultLoader {
  constructor({send, log = () => {}, workerFactory = options => new Worker(path.join(__dirname, 'mobility-result-worker.js'), options)}) {
    this.send = send; this.log = log; this.workerFactory = workerFactory; this.serial = 0; this.pending = null;
  }
  get active() { return !!this.pending; }
  load(directory, {verifyNodeLoad, stillCurrent = () => true} = {}) {
    if (this.active) return Promise.reject(Error('A saved result is already opening'));
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const worker = this.workerFactory({workerData: {directory}, resourceLimits: {maxOldGenerationSizeMb: 4096}});
      const state = {id, worker, seq: 0, waiting: 0, done: false, verification: [], timer: null, fail: null};
      this.pending = state;
      const release = () => { clearTimeout(state.timer); if (this.pending === state) this.pending = null; };
      const fail = error => {
        if (this.pending !== state) return;
        release(); worker.terminate().catch(() => {});
        this.log('FAILED', {directory, error: error.message});
        this.send('mobility-result-progress', {id, active: false, error: error.message});
        reject(error);
      };
      state.fail = fail;
      const deadline = ms => { clearTimeout(state.timer); state.timer = setTimeout(() => fail(Error('Opening saved results timed out; the saved files are unchanged')), ms); };
      this.log('READ_START', {directory});
      this.send('mobility-result-progress', {id, active: true, stage: 'Reading and checking saved results'});
      deadline(1800000);
      worker.on('message', message => {
        if (this.pending !== state) return;
        try {
          if (!stillCurrent()) throw Error('Result loading was cancelled');
          if (message.type === 'error') throw Error(message.error);
          if (message.type === 'progress') {
            this.send('mobility-result-progress', {id, active: true, stage: message.stage, current: message.current, total: message.total});
            if (!message.current || message.current === message.total) this.log('PROGRESS', message);
          } else if (message.type === 'chunk') {
            if (state.waiting || message.seq !== state.seq + 1 || typeof message.text !== 'string' || message.text.length > CHUNK_CHARS) throw Error('Invalid result transfer sequence');
            state.seq = state.waiting = message.seq;
            if (message.section === 'nodeLoad' && verifyNodeLoad) {
              state.verification.push(message.text);
              if (message.end) { verifyNodeLoad(JSON.parse(state.verification.join('')) ?? undefined); state.verification = []; }
            }
            deadline(120000);
            this.send('mobility-result-chunk', {id, seq: message.seq, section: message.section, text: message.text, end: message.end});
          } else if (message.type === 'done') {
            if (state.waiting) throw Error('Result transfer ended before the page acknowledged it');
            state.done = true;
          } else throw Error('Unknown result reader response');
        } catch (error) { fail(error); }
      });
      worker.once('error', fail);
      worker.once('exit', code => {
        if (this.pending !== state) return;
        if (code !== 0 || !state.done) { fail(Error('Result reader exited before completion (code ' + code + ')')); return; }
        release(); this.log('DISPLAY_READY', {directory, chunks: state.seq});
        this.send('mobility-result-progress', {id, active: false}); resolve();
      });
    });
  }
  acknowledge({id, seq, error}) {
    const state = this.pending;
    if (!state || state.id !== id || state.waiting !== seq || !seq) return false;
    if (error) { state.fail(Error('Could not display saved results: ' + String(error))); return false; }
    state.waiting = 0; state.worker.postMessage({ack: seq}); return true;
  }
  cancel() { this.pending?.fail(Error('Result loading was cancelled')); }
}
module.exports = {MobilityResultLoader};

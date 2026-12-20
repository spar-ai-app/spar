'use strict';

// Only the detached worker gets a simulated clock. Its watchdog and heartbeat
// threads still use real time, as do the CLI and competing capture process.
if (process.send && require('node:worker_threads').isMainThread) {
  const fs = require('node:fs');
  const data = require('../../lib/hub/sync-data');
  const { slices, gate, catchUpMs } = JSON.parse(process.env.SPAR_FIXTURE_CATCH_UP);
  let now, sliceMs;
  process.once('message', message => {
    require('../../lib/hub/sync').timing.chunkMs = Infinity;
    sliceMs = message.budget;
    now = message.cap - catchUpMs;
    Date.now = () => now;
  });
  const apply = data.apply;
  data.apply = (...args) => {
    const complete = apply(...args);
    if (complete) now += sliceMs;
    return complete;
  };
  // Each slice opens the key once. Hold the second slice until the parent
  // has checked the live lease and written its local capture.
  require('../../lib/hub/sync-keystore').keystore = () => ({ get() {
    fs.appendFileSync(slices, '.');
    if (fs.statSync(slices).size === 2) {
      const flag = new Int32Array(new SharedArrayBuffer(4));
      while (fs.existsSync(gate)) Atomics.wait(flag, 0, 0, 10);
    }
    return Buffer.alloc(32, 17);
  } });
}

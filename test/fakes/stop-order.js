'use strict';
// Loaded into spar to record, in order, the process groups it kills and the Gemini folders it removes.
const fs = require('node:fs');
const path = require('node:path');
const log = line => fs.appendFileSync(path.join(process.env.FAKE_STATE, 'stop-order.log'), line + '\n');
const { kill } = process, { rmSync } = fs;
process.kill = (pid, signal) => {
  if (pid < 0 && signal === 'SIGKILL') log('kill ' + -pid);
  return kill.call(process, pid, signal);
};
fs.rmSync = (target, options) => {
  const name = path.basename(String(target));
  if (name.startsWith('spar-connector-gemini-')) log('rm ' + name);
  return rmSync(target, options);
};

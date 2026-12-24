'use strict';

// Loaded into a spar mcp front with --require: its clock is ahead by the number of milliseconds in the
// file FIXTURE_CLOCK names, so a test can let a long pause pass at once.
const fs = require('node:fs');
// Every process this is loaded into, the front and its workers, says who it is, so that the test can
// wait for each to end.
if (process.env.FIXTURE_PIDS) fs.appendFileSync(process.env.FIXTURE_PIDS, process.pid + '\n');
const real = Date.now;
Date.now = () => {
  let ahead = 0;
  try { ahead = Number(fs.readFileSync(process.env.FIXTURE_CLOCK, 'utf8')) || 0; }
  catch { /* no file: the real time */ }
  return real() + ahead;
};

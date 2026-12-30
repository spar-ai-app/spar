'use strict';

const limit = setTimeout(() => end(`The test was not done after 20 seconds, at the step "${step}".\n`), 20000);

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspect } = require('node:util');
const { command, state, watch } = require('../../lib/stop.js');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
process.env.HOME = home;
if (process.platform === 'win32') process.env.USERPROFILE = home;
process.stdin.isTTY = true;
process.stdin.resume();

let sawPrompt = false;
const stderrWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, enc, cb) => {
  if (String(chunk).includes('Type resume to clear the stop:')) sawPrompt = true;
  return stderrWrite(chunk, enc, cb);
};

let step = 'start';
let ending = false;

// Only the first ending reports. The exit waits for the report, but less than 2 seconds.
function end(report) {
  if (ending) return;
  ending = true;
  setTimeout(() => process.exit(1), 1900);
  stderrWrite(report, () => process.exit(1));
}

async function waitPrompt() {
  const start = Date.now();
  while (!sawPrompt && Date.now() - start < 2000) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(sawPrompt, true);
}

async function confirmClear() {
  sawPrompt = false;
  const pending = command(['--clear']);
  await waitPrompt();
  process.stdin.push('resume\n');
  await pending;
}

(async () => {
  step = 'first stop';
  await command(['--reason', 'first']);
  const first = state();
  assert.equal(first.reason, 'first');
  assert.equal(typeof first.when, 'string');
  assert.equal(Number.isFinite(Date.parse(first.when)), true);

  sawPrompt = false;
  const clearing = command(['--clear']);
  step = 'prompt of the changed clear';
  await waitPrompt();
  step = 'second stop';
  await command(['--reason', 'second']);
  process.stdin.push('resume\n');
  step = 'answer of the changed clear';
  await assert.rejects(clearing, /Stop changed/);
  const kept = state();
  assert.equal(kept.reason, 'first');

  step = 'clear of the kept stop';
  if (state()) await confirmClear();
  assert.equal(state(), null);

  let stopped = null;
  const halt = watch(error => { stopped = error; });
  step = 'third stop';
  await command(['--reason', 'brief']);
  step = 'clear of the brief stop';
  await confirmClear();
  step = 'wait for the watch';
  await new Promise(resolve => setTimeout(resolve, 2500));
  halt();
  assert.equal(Boolean(stopped), true);
  assert.equal(stopped.code, 'SPAR_STOPPED');
})().then(() => {
  clearTimeout(limit);
}).catch(error => {
  clearTimeout(limit);
  end(`The test failed at the step "${step}":\n${inspect(error)}\n`);
});

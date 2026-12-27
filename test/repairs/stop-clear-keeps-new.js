'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
  await command(['--reason', 'first']);
  const first = state();
  assert.equal(first.reason, 'first');
  assert.equal(typeof first.when, 'string');
  assert.equal(Number.isFinite(Date.parse(first.when)), true);

  sawPrompt = false;
  const clearing = command(['--clear']);
  await waitPrompt();
  await command(['--reason', 'second']);
  process.stdin.push('resume\n');
  await assert.rejects(clearing, /Stop changed/);
  const kept = state();
  assert.equal(kept.reason, 'first');

  if (state()) await confirmClear();
  assert.equal(state(), null);

  let stopped = null;
  const halt = watch(error => { stopped = error; });
  await command(['--reason', 'brief']);
  await confirmClear();
  await new Promise(resolve => setTimeout(resolve, 2500));
  halt();
  assert.equal(Boolean(stopped), true);
  assert.equal(stopped.code, 'SPAR_STOPPED');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

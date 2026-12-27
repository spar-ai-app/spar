'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { runRemote } = require('../../lib/remote/cli.js');
const { storage } = require('../../lib/remote/state.js');

function freshHome() {
  process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  process.env.USERPROFILE = process.env.HOME;
  delete process.env.SPAR_PLAYER;
}
function sleeper(ms) {
  return spawn(process.execPath, ['-e', `setTimeout(()=>{}, ${ms})`], { stdio: 'ignore' });
}
async function writeState(pid) {
  const store = storage();
  store.init();
  store.saveState({ mode: 'SYNTHETIC', run: 'r1', pid, port: 8787, dir: '/tmp/x' });
}
async function attempt() {
  try { return { value: await runRemote(['stop']) }; }
  catch (error) { return { error }; }
}
if (!require('../../lib/hub/store.js').sqlite()) process.exit(0);
async function main() {
  freshHome();
  assert.equal(await runRemote(['stop']), 0);

  freshHome();
  const slow = sleeper(30000);
  await writeState(slow.pid);
  const timer = setTimeout(() => slow.kill(), 4000);
  const slowStart = Date.now();
  const slowResult = await attempt();
  const slowMs = Date.now() - slowStart;
  assert.equal(slowResult.error, undefined, slowResult.error && slowResult.error.stack);
  assert.equal(slowResult.value, 0);
  assert.ok(slowMs >= 3500, `slow stop took ${slowMs}ms`);
  clearTimeout(timer);

  freshHome();
  const dead = sleeper(0);
  await new Promise(resolve => dead.once('exit', resolve));
  await writeState(dead.pid);
  const deadStart = Date.now();
  assert.equal(await runRemote(['stop']), 0);
  assert.ok(Date.now() - deadStart < 2000, 'already-exited stop was not immediate');

  freshHome();
  const stuck = sleeper(30000);
  await writeState(stuck.pid);
  const stuckStart = Date.now();
  const stuckResult = await attempt();
  const stuckMs = Date.now() - stuckStart;
  assert.equal(stuckResult.error && stuckResult.error.message, 'Remote access is disabled. The listener has not exited yet.');
  assert.ok(stuckMs >= 9000, `stuck stop threw after ${stuckMs}ms`);
  stuck.kill();
}
main().catch(error => { console.error(error); process.exitCode = 1; });

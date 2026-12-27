'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-p34-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const stop = require('../../lib/stop');
const budget = require('../../lib/anthropic-budget');

const originalLockSync = budget.lockSync;
const originalUnlock = budget.unlock;
const stopFile = path.join(home, '.spar', 'STOP');

async function runCaptured(fn) {
  const originalLog = console.log;
  console.log = () => {};
  try { return await fn(); } finally { console.log = originalLog; }
}

async function resetFirst() {
  try { fs.unlinkSync(stopFile); } catch (error) { assert.equal(error.code, 'ENOENT'); }
  await runCaptured(() => stop.command(['--reason', 'first']));
  assert.equal(stop.state()?.reason, 'first');
}

async function main() {
  await runCaptured(() => stop.command(['--reason', 'first']));
  assert.equal(stop.state()?.reason, 'first');

  // Case A: first lockSync fails; second deletes the file and returns a lock.
  let callsA = 0;
  try {
    budget.lockSync = () => {
      callsA++;
      if (callsA === 1) throw new Error('locked');
      fs.unlinkSync(stopFile);
      return {};
    };
    budget.unlock = () => {};
    await runCaptured(() => stop.command(['--reason', 'second']));
    assert.equal(stop.state()?.reason, 'second');
    assert.equal(callsA, 2);
  } finally {
    budget.lockSync = originalLockSync;
    budget.unlock = originalUnlock;
  }

  // Case A2: deletion happens during the retries, before a lock is had.
  await resetFirst();
  let callsA2 = 0;
  try {
    budget.lockSync = () => {
      callsA2++;
      if (callsA2 === 1) throw new Error('locked');
      if (callsA2 === 2) { fs.unlinkSync(stopFile); throw new Error('locked'); }
      return {};
    };
    budget.unlock = () => {};
    await runCaptured(() => stop.command(['--reason', 'second']));
    assert.equal(stop.state()?.reason, 'second');
    assert.equal(callsA2, 3);
  } finally {
    budget.lockSync = originalLockSync;
    budget.unlock = originalUnlock;
  }

  // Case B: lockSync always throws; the file must still be there.
  await resetFirst();
  try {
    budget.lockSync = () => { throw new Error('locked'); };
    budget.unlock = () => {};
    await assert.rejects(
      runCaptured(() => stop.command(['--reason', 'second'])),
      (error) => {
        assert.equal(error.message, 'The stop is in place now, but a running "spar stop --clear" may still remove it. Run spar stop again.');
        return true;
      },
    );
    assert.notEqual(stop.state(), null);
  } finally {
    budget.lockSync = originalLockSync;
    budget.unlock = originalUnlock;
  }

  // Case D: a retry deletes the file and no lock is ever had; restore it before throwing.
  await resetFirst();
  let callsD = 0;
  try {
    budget.lockSync = () => {
      callsD++;
      if (callsD === 2) { try { fs.unlinkSync(stopFile); } catch {} }
      throw new Error('locked');
    };
    budget.unlock = () => {};
    await assert.rejects(
      runCaptured(() => stop.command(['--reason', 'second'])),
      (error) => {
        assert.equal(error.message, 'The stop is in place now, but a running "spar stop --clear" may still remove it. Run spar stop again.');
        return true;
      },
    );
    assert.equal(stop.state()?.reason, 'second');
  } finally {
    budget.lockSync = originalLockSync;
    budget.unlock = originalUnlock;
  }

  // Case C: lockSync works at once and the file is there.
  await resetFirst();
  try {
    budget.lockSync = () => ({});
    budget.unlock = () => {};
    await runCaptured(() => stop.command(['--reason', 'second']));
    assert.equal(stop.state()?.reason, 'first');
  } finally {
    budget.lockSync = originalLockSync;
    budget.unlock = originalUnlock;
  }
}

main().catch((error) => {
  if (!(error instanceof assert.AssertionError)) {
    assert.fail(`expected an AssertionError, got: ${error && error.stack ? error.stack : error}`);
  }
  throw error;
});

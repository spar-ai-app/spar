'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { lockSync, setLockWait, unlock } = require('../../lib/anthropic-budget.js');

const previousWait = setLockWait(0);
Object.defineProperty(process, 'platform', { value: 'win32' });
const origRename = fs.renameSync;

function freshPaths() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  return { windows: true, dir, lock: path.join(dir, 'anthropic-budget.lock'), label: 'Claude API' };
}

function patchStagingEperm(lockPath) {
  fs.renameSync = function (from, to) {
    if (to === lockPath) {
      const error = new Error('EPERM: operation not permitted, rename');
      error.code = 'EPERM';
      throw error;
    }
    return origRename.apply(this, arguments);
  };
}

try {
  const pathsOk = freshPaths();
  const got = lockSync(pathsOk);
  assert.equal(got, pathsOk.lock);
  const owner = JSON.parse(fs.readFileSync(path.join(got, 'owner'), 'utf8'));
  assert.equal(owner.pid, process.pid);
  assert.equal(typeof owner.token, 'string');
  assert.equal(owner.token.length, 36);
  unlock(got);

  const pathsEperm = freshPaths();
  patchStagingEperm(pathsEperm.lock);
  assert.throws(() => lockSync(pathsEperm), (err) => {
    assert.equal(err.message, 'Windows refused access to the Claude API budget folder.');
    assert.equal(err.code, 'EPERM');
    assert.equal(err.cause.message, 'EPERM: operation not permitted, rename');
    return true;
  });
  fs.renameSync = origRename;
  assert.equal(fs.lstatSync(pathsEperm.lock, { throwIfNoEntry: false }), undefined);

  const pathsNoLabel = freshPaths();
  pathsNoLabel.lock = path.join(pathsNoLabel.dir, 'registry.lock');
  delete pathsNoLabel.label;
  patchStagingEperm(pathsNoLabel.lock);
  assert.throws(() => lockSync(pathsNoLabel), (err) => {
    assert.equal(err.message, 'Windows refused access to the folder for registry.lock.');
    assert.equal(err.code, 'EPERM');
    assert.equal(err.cause.message, 'EPERM: operation not permitted, rename');
    return true;
  });
  fs.renameSync = origRename;
  assert.equal(fs.lstatSync(pathsNoLabel.lock, { throwIfNoEntry: false }), undefined);

  const pathsHeld = freshPaths();
  fs.mkdirSync(pathsHeld.lock, { mode: 0o700 });
  fs.writeFileSync(path.join(pathsHeld.lock, 'owner'),
    JSON.stringify({ pid: process.pid, token: 'held-token', scope: 'held' }), { mode: 0o600 });
  patchStagingEperm(pathsHeld.lock);
  assert.throws(() => lockSync(pathsHeld), { message: 'Claude API budget is locked. Try again shortly.' });
} finally {
  fs.renameSync = origRename;
  setLockWait(previousWait);
}

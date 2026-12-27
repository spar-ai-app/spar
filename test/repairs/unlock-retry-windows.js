'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { unlock } = require('../../lib/anthropic-budget.js');

function makeLock() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  const lockDir = path.join(root, 'anthropic-budget.lock');
  fs.mkdirSync(lockDir);
  fs.writeFileSync(path.join(lockDir, 'owner'), JSON.stringify({ pid: process.pid, token: 't' }));
  return { root, lockDir };
}

function withRename(failures, code, fn) {
  const real = fs.renameSync;
  let calls = 0;
  fs.renameSync = function (from, to) {
    calls++;
    if (calls <= failures) throw Object.assign(new Error(code), { code });
    return real(from, to);
  };
  try { return fn(calls => calls); } finally { fs.renameSync = real; }
  // calls is not returned through fn; count via closure below instead
}

function runPatch(failures, code, lockDir) {
  const real = fs.renameSync;
  let calls = 0;
  fs.renameSync = function (from, to) {
    calls++;
    if (calls <= failures) throw Object.assign(new Error(code), { code });
    return real(from, to);
  };
  try { unlock(lockDir); } finally { fs.renameSync = real; }
  return calls;
}

// Ordinary valid input: no injected error.
{
  const { lockDir } = makeLock();
  unlock(lockDir);
  assert.equal(fs.existsSync(lockDir), false);
}

// EPERM once, then success.
{
  const { lockDir } = makeLock();
  assert.doesNotThrow(() => runPatch(1, 'EPERM', lockDir));
  assert.equal(fs.existsSync(lockDir), false);
}

// EACCES twice, then success.
{
  const { lockDir } = makeLock();
  assert.doesNotThrow(() => runPatch(2, 'EACCES', lockDir));
  assert.equal(fs.existsSync(lockDir), false);
}

// EACCES always: bounded retry, exactly 51 attempts, lock kept.
{
  const { lockDir } = makeLock();
  let calls = 0;
  const real = fs.renameSync;
  fs.renameSync = function () {
    calls++;
    throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
  };
  try {
    assert.throws(() => unlock(lockDir), error => error.code === 'EACCES');
  } finally { fs.renameSync = real; }
  assert.equal(calls, 51);
  assert.equal(fs.existsSync(lockDir), true);
}

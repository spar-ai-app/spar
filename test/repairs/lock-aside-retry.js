'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const budget = require('../../lib/anthropic-budget.js');
const origRename = fs.renameSync;
const origPlatform = process.platform;
const setPlatform = v => Object.defineProperty(process, 'platform', { value: v, configurable: true });
const makePaths = windows => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  return { dir, file: path.join(dir, 'anthropic-budget.json'), lock: path.join(dir, 'anthropic-budget.lock'),
    log: path.join(dir, 'anthropic-spend.log'), provider: 'anthropic', label: 'Claude API', windows };
};
const deadLock = paths => {
  fs.mkdirSync(paths.lock);
  fs.writeFileSync(path.join(paths.lock, 'owner'), JSON.stringify({ pid: 999999, scope: budget.lockScope(), token: 'dead-token' }));
  return paths.lock;
};
const isAside = dst => path.basename(String(dst)) === 'stale' && path.basename(path.dirname(String(dst))).endsWith('.clearing');
const stubRename = (mode) => {
  let done = false;
  fs.renameSync = (src, dst, ...rest) => {
    if (isAside(dst) && (mode === 'always' || !done)) {
      done = true;
      const e = new Error(mode === 'always' ? 'EPERM' : 'EPERM'); e.code = mode === 'always' ? 'EPERM' : 'EPERM';
      throw e;
    }
    return origRename(src, dst, ...rest);
  };
};
const restore = () => { fs.renameSync = origRename; setPlatform(origPlatform); };
const expectThrow = (fn, code) => {
  try { fn(); } catch (e) { assert.equal(e.code, code); return; }
  assert.fail('expected throw ' + code);
};
try {
  setPlatform('win32');
  // 1) transient EPERM, lockSync recovers
  {
    const paths = makePaths(true); const lockDir = deadLock(paths);
    stubRename('once');
    try {
      let got; try { got = budget.lockSync(paths, 1000); } catch (e) { assert.fail('lockSync threw ' + e.code); }
      assert.equal(got, lockDir);
      assert.equal(JSON.parse(fs.readFileSync(path.join(lockDir, 'owner'), 'utf8')).pid, process.pid);
    } finally { restore(); setPlatform('win32'); }
  }
  // 2) persistent EPERM, clearDeadLock returns false
  {
    const paths = makePaths(true); const lockDir = deadLock(paths);
    stubRename('always');
    try {
      let got; try { got = budget.clearDeadLock(lockDir); } catch (e) { assert.fail('clearDeadLock threw ' + e.code); }
      assert.equal(got, false);
    } finally { restore(); setPlatform('win32'); }
  }
  // 4) non-EPERM still throws (run before restoring platform check for 3)
  {
    const paths = makePaths(true); const lockDir = deadLock(paths);
    fs.renameSync = (src, dst, ...rest) => {
      if (isAside(dst)) { const e = new Error('EIO'); e.code = 'EIO'; throw e; }
      return origRename(src, dst, ...rest);
    };
    try { expectThrow(() => budget.clearDeadLock(lockDir), 'EIO'); } finally { restore(); }
  }
} finally { restore(); }
// 3) ordinary valid input, non-Windows
{
  const paths = makePaths(true);
  const got = budget.lockSync(paths, 1000);
  assert.equal(got, paths.lock);
  assert.equal(JSON.parse(fs.readFileSync(path.join(got, 'owner'), 'utf8')).pid, process.pid);
}

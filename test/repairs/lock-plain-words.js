'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const budget = require('../../lib/anthropic-budget.js');

const originalRename = fs.renameSync;
const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
function stubWin32() {
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, writable: true });
  return () => Object.defineProperty(process, 'platform', platformDescriptor);
}
function makePaths(name, lockName, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  const lock = path.join(dir, lockName);
  return { dir, file: path.join(dir, 'budget.json'), lock, log: path.join(dir, 'spend.log'),
    provider: 'anthropic', windows: true, ...(label ? { label } : {}) };
}
function armEperm(lock, err) {
  let armed = true;
  fs.renameSync = (src, dst) => {
    if (armed && src.endsWith('.new') && dst === lock) { armed = false; throw err; }
    return originalRename(src, dst);
  };
  return () => { fs.renameSync = originalRename; };
}
function thrown(fn) {
  try { fn(); } catch (error) { return error; }
  assert.fail('expected lockSync to throw');
}

const eperm = Object.assign(new Error("EPERM: operation not permitted, rename 'C:\\Users\\...\\anthropic-budget.lock.<uuid>.new' -> '...anthropic-budget.lock'"), { code: 'EPERM' });
budget.setLockWait(0);

// 1) Absent lock, labeled: plain sentence, preserving code and cause.
{
  const paths = makePaths('lq', 'anthropic-budget.lock', 'Claude API');
  const restorePlatform = stubWin32();
  const restoreRename = armEperm(paths.lock, eperm);
  const error = thrown(() => budget.lockSync(paths, 0));
  restoreRename(); restorePlatform();
  assert.equal(error.message, 'Windows refused access to the Claude API budget folder.');
  assert.equal(error.code, 'EPERM');
  assert.equal(error.cause, eperm);
  assert.equal(error.cause.message, eperm.message);
}

// 1b) Absent lock, unlabeled registry.lock: basename form.
{
  const paths = makePaths('lq', 'registry.lock');
  const restorePlatform = stubWin32();
  const restoreRename = armEperm(paths.lock, eperm);
  const error = thrown(() => budget.lockSync(paths, 0));
  restoreRename(); restorePlatform();
  assert.equal(error.message, 'Windows refused access to the folder for registry.lock.');
  assert.equal(error.code, 'EPERM');
  assert.equal(error.cause, eperm);
}

// 2) Lock present: unchanged locked message.
{
  const paths = makePaths('lq', 'anthropic-budget.lock', 'Claude API');
  fs.mkdirSync(paths.lock, { mode: 0o700 });
  const restorePlatform = stubWin32();
  const restoreRename = armEperm(paths.lock, eperm);
  const error = thrown(() => budget.lockSync(paths, 0));
  restoreRename(); restorePlatform();
  assert.equal(error.message, 'Claude API budget is locked. Try again shortly.');
}

// 3) Ordinary valid input on a free lock.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
  const paths = { windows: true, dir, file: path.join(dir, 'budget.json'), lock: path.join(dir, 'anthropic-budget.lock'),
    log: path.join(dir, 'spend.log'), provider: 'anthropic', label: 'Claude API' };
  const lockDir = budget.lockSync(paths, 100);
  assert.equal(lockDir, paths.lock);
  const owner = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner'), 'utf8'));
  assert.equal(owner.pid, process.pid);
  assert.equal(typeof owner.token, 'string');
  budget.unlock(lockDir);
}

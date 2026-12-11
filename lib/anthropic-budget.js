'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const { setTimeout: delay } = require('timers/promises');

const scale = 1e9; // All model prices, including cache prices, are exact in nanodollars.
// Allow a 128K-token stream at roughly 36 tokens per second, including thinking.
const requestTimeout = 90 * 60 * 1000;
let lockWait = 5000;
// An ownerless lock or a .clearing folder this old (in ms) is left over from a crash and is cleared.
const staleAge = 30000;
// Tests shorten the lock wait. Returns the previous value.
function setLockWait(ms) {
  const previous = lockWait;
  lockWait = ms;
  return previous;
}
const off = '1970-01-01T00:00:00.000Z';
const setCommand = 'Run spar players budget anthropic --cap <usd> --until <ISO time with timezone>.';
const dir = () => path.join(os.homedir(), '.spar');
const file = () => path.join(dir(), 'anthropic-budget.json');
const validMoney = value => Number.isFinite(value) && value >= 0 && Number.isSafeInteger(Math.round(value * scale));
const dollars = value => '$' + value.toFixed(9).replace(/0+$/, '').replace(/\.$/, '.00');

function checkPrivate(stat) {
  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600) {
    throw new Error('Claude API files must be regular files owned by you with mode 0600.');
  }
}

function openPrivate(file, flags) {
  // Require working POSIX ownership and mode checks before trusting local credentials.
  if (!process.getuid || !fs.constants.O_NOFOLLOW) {
    throw new Error('Claude API storage requires POSIX file permissions.');
  }
  const fd = fs.openSync(file, flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  try { checkPrivate(fs.fstatSync(fd)); }
  catch (error) { fs.closeSync(fd); throw error; }
  return fd;
}

function readPrivate(file) {
  const fd = openPrivate(file, fs.constants.O_RDONLY);
  try { return fs.readFileSync(fd, 'utf8'); }
  finally { fs.closeSync(fd); }
}

function readBudget() {
  let raw;
  try {
    if (!process.getuid && !fs.lstatSync(file(), { throwIfNoEntry: false })) return null;
    raw = readPrivate(file());
  }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  let budget;
  try { budget = JSON.parse(raw); } catch { /* invalid budget */ }
  if (!validMoney(budget?.cap_usd) || !validMoney(budget.spent_usd) ||
      typeof budget.until !== 'string' || !Number.isFinite(Date.parse(budget.until)) || !Number.isSafeInteger(budget.calls) || budget.calls < 0) {
    throw new Error('Claude API budget file is invalid.');
  }
  return budget;
}

function status({ doctor = false } = {}) {
  let budget;
  try { budget = readBudget(); }
  catch { return 'Claude API budget: unavailable'; }
  if (!budget || budget.until === off) return 'Claude API budget: not set';
  const left = Date.now() >= Date.parse(budget.until) ? 0 : Math.max(0, budget.cap_usd - budget.spent_usd);
  const balance = `${dollars(left)} left until ${new Date(budget.until).toISOString()}`;
  return 'Claude API budget: ' + (doctor ? balance :
    `${balance} | cap ${dollars(budget.cap_usd)} | spent ${dollars(budget.spent_usd)}`);
}

// Where a lock owner's PID means something: this computer and, on Linux, this PID namespace.
function lockScope() {
  let namespace = '';
  if (process.platform === 'linux') {
    try { namespace = fs.readlinkSync('/proc/self/ns/pid'); } catch { return null; }
  }
  return [os.hostname(), process.platform, namespace].join(' ');
}

function lockOwner(lockDir) {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner'), 'utf8'));
    return Number.isSafeInteger(record?.pid) && record.pid > 0 && typeof record.token === 'string' ? record : null;
  } catch { return null; }
}

// Whether a folder was last changed more than staleAge ago. A missing folder or a non-folder is not stale.
function isStale(folder) {
  const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
  return Boolean(stat?.isDirectory()) && Date.now() - stat.mtimeMs > staleAge;
}

// Moves a folder to a unique name next to it, then deletes it. Moving first means a half-deleted folder
// never sits under the lock's own name. A delete that fails leaves a leftover for sweepLeftovers.
function discard(folder) {
  const gone = `${folder}.${randomUUID()}.old`;
  try { fs.renameSync(folder, gone); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  try { fs.rmSync(gone, { recursive: true, force: true }); } catch { /* swept later */ }
}

// Removes a folder left by a crash. Another process can replace the stale folder between the age check
// and the move, so the age is checked again after the move (a rename keeps a folder's mtime), and a fresh
// folder is put back.
function discardStale(folder) {
  if (!isStale(folder)) return;
  const gone = `${folder}.${randomUUID()}.old`;
  try { fs.renameSync(folder, gone); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!isStale(gone)) {
    // If yet another folder has taken the name, this one stays aside and is swept once it is stale.
    try { fs.renameSync(gone, folder); } catch { /* swept later */ }
    return;
  }
  try { fs.rmSync(gone, { recursive: true, force: true }); } catch { /* swept later */ }
}

// Staging (.new) and released (.old) folders older than staleAge were left by a crash and are removed.
const leftover = /^anthropic-budget\.lock(?:\.clearing)?\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:new|old)$/;
function sweepLeftovers() {
  let names;
  try { names = fs.readdirSync(dir()); } catch { return; }
  for (const name of names) {
    const folder = path.join(dir(), name);
    if (!leftover.test(name)) continue;
    try { if (isStale(folder)) fs.rmSync(folder, { recursive: true, force: true }); } catch { /* tried again next time */ }
  }
}

// Clears an ownerless lock left by a crash, while holding .clearing. A live lock always has its owner
// record, since it is renamed into place with it. An empty folder is removed with rmdir, which fails if a
// new lock has just replaced it. A folder with other files (a leftover budget.json) cannot be replaced by
// a rename, so once it is still ownerless it can be moved aside.
function clearOwnerless(lockDir, clearing) {
  if (!isStale(lockDir) || lockOwner(lockDir)) return false;
  try { fs.rmdirSync(lockDir); return true; }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
  }
  if (lockOwner(lockDir)) return false;
  return moveAside(lockDir, clearing);
}

// Moves the lock into .clearing. ENOENT means the lock or .clearing went away meanwhile; the caller tries again.
function moveAside(lockDir, clearing) {
  try { fs.renameSync(lockDir, path.join(clearing, 'stale')); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// A lock is cleared when its owner PID is known, on this computer, and no longer running, or when it has
// had no owner record for staleAge. Recovery is serialized by .clearing, and the lock is checked again
// before the folder is moved aside. A .clearing folder older than staleAge is left from a crash and removed.
function clearDeadLock(lockDir) {
  const clearing = lockDir + '.clearing';
  const record = lockOwner(lockDir);
  if (record) {
    const scope = lockScope();
    if (!scope || record.scope !== scope) return false;
    try { process.kill(record.pid, 0); return false; }
    catch (error) { if (error.code !== 'ESRCH') return false; }
  } else if (!isStale(lockDir)) return false;
  try { fs.mkdirSync(clearing, { mode: 0o700 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    discardStale(clearing);
    return false;
  }
  try {
    if (!record) return clearOwnerless(lockDir, clearing);
    if (lockOwner(lockDir)?.token !== record.token) return false;
    return moveAside(lockDir, clearing);
  } finally { fs.rmSync(clearing, { recursive: true, force: true }); }
}

function tryLock() {
  if (!process.getuid || !fs.constants.O_NOFOLLOW) throw new Error('Claude API storage requires POSIX file permissions.');
  fs.mkdirSync(dir(), { mode: 0o700, recursive: true });
  const stat = fs.lstatSync(dir());
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022)) {
    throw new Error('Claude API storage directory ~/.spar must be owned by you and writable only by you. If you own it, run chmod 700 ~/.spar.');
  }
  const lockDir = path.join(dir(), 'anthropic-budget.lock');
  // The lock folder is built with its owner record under a unique name and renamed into place, so a
  // lock never exists without an owner. The rename fails while another lock (which has an owner) is there.
  const staging = `${lockDir}.${randomUUID()}.new`;
  fs.mkdirSync(staging, { mode: 0o700 });
  try {
    fs.writeFileSync(path.join(staging, 'owner'), JSON.stringify({ pid: process.pid, scope: lockScope(), token: randomUUID() }),
      { mode: 0o600, flag: 'wx' });
    fs.renameSync(staging, lockDir);
    sweepLeftovers();
    return lockDir;
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
  }
  clearDeadLock(lockDir);
  return null;
}

const lockedError = () => new Error('Claude API budget is locked. If no spar process is using it, remove ~/.spar/anthropic-budget.lock.');

function lockSync(wait = lockWait) {
  const deadline = Date.now() + wait;
  const sleeping = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    const lockDir = tryLock();
    if (lockDir) return lockDir;
    if (Date.now() >= deadline) throw lockedError();
    Atomics.wait(sleeping, 0, 0, 20);
  }
}

async function lock(wait = lockWait) {
  const deadline = Date.now() + wait;
  for (;;) {
    const lockDir = tryLock();
    if (lockDir) return lockDir;
    if (Date.now() >= deadline) throw lockedError();
    await delay(20);
  }
}

// The whole folder is renamed away first, so the lock is never left ownerless or half removed, even
// when a failed write left a budget.json in it.
function unlock(lockDir) {
  discard(lockDir);
}

function writeBudget(lockDir, budget) {
  const tmp = path.join(lockDir, 'budget.json');
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, JSON.stringify(budget) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file());
    const parent = fs.openSync(dir(), 'r');
    try { fs.fsyncSync(parent); }
    finally { fs.closeSync(parent); }
  } finally {
    try { fs.unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function configure(args, say) {
  if (!args.length) return say(status());
  let cap, until;
  if (args.length === 1 && args[0] === '--off') {
    until = off;
  } else {
    const flags = new Map([[args[0], args[1]], [args[2], args[3]]]);
    const amount = flags.get('--cap');
    const expiry = flags.get('--until');
    cap = Number(amount);
    const time = Date.parse(expiry);
    if (args.length !== 4 || !/^(?:\d+(?:\.\d{1,9})?|\.\d{1,9})$/.test(amount || '') ||
        !validMoney(cap) || cap <= 0 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(expiry || '') ||
        !Number.isFinite(time) || time <= Date.now()) {
      throw new Error('Use spar players budget anthropic --cap <positive USD> --until <future ISO time with timezone>, or --off.');
    }
    until = new Date(time).toISOString();
  }
  const lockDir = lockSync();
  try {
    const budget = readBudget();
    if (budget || until !== off) {
      writeBudget(lockDir, { cap_usd: cap ?? budget.cap_usd, until,
        spent_usd: budget?.spent_usd ?? 0, calls: budget?.calls ?? 0 });
    }
  } finally { unlock(lockDir); }
  say(status());
}

const unavailable = message => Object.assign(new Error(message), { budgetUnavailable: true });

function checkRequestWindow(until) {
  const remaining = Date.parse(until) - Date.now();
  if (remaining <= 0) throw unavailable('Claude API budget has expired.');
  if (remaining < requestTimeout) throw unavailable(`Claude API budget expires in less than ${requestTimeout / 1000} seconds.`);
}

function checkBudget(budget, reservation) {
  if (!budget || budget.until === off) throw unavailable('Claude API has no budget set. ' + setCommand);
  checkRequestWindow(budget.until);
  const spent = Math.round(budget.spent_usd * scale);
  if (reservation > Math.round(budget.cap_usd * scale) - spent) throw unavailable('Claude API call would exceed the remaining budget.');
  if (budget.calls === Number.MAX_SAFE_INTEGER) throw unavailable('Claude API call count is exhausted.');
  return spent;
}

// Applies the difference between the actual cost and the reservation to the budget as it is now, so
// requests that ran at the same time all count. An overrun switches the budget off.
async function settle(reservation, usage) {
  const lockDir = await lock();
  try {
    const budget = readBudget();
    if (!budget) throw new Error('Claude API budget file is missing.');
    const spent = Math.round(budget.spent_usd * scale) + usage.cost - reservation;
    writeBudget(lockDir, { ...budget, until: usage.cost > reservation ? off : budget.until,
      spent_usd: Math.max(0, spent) / scale, calls: Math.max(0, budget.calls - Number(Boolean(usage.unsent))) });
  } finally { unlock(lockDir); }
}

// Reserve under the lock, send without it, then settle under the lock again. The key is read by
// prepare() before the lock is taken. If the settling lock cannot be taken, the reservation stays.
async function charge(model, reservation, prepare) {
  checkBudget(readBudget(), reservation);
  const send = prepare();
  let log, until;
  const lockDir = await lock();
  try {
    const budget = readBudget();
    const spent = checkBudget(budget, reservation);
    log = openPrivate(path.join(dir(), 'anthropic-spend.log'),
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND);
    writeBudget(lockDir, { ...budget, spent_usd: (spent + reservation) / scale, calls: budget.calls + 1 });
    until = budget.until;
  } catch (error) {
    if (log !== undefined) fs.closeSync(log);
    throw error;
  } finally { unlock(lockDir); }
  let usage, cost = reservation;
  const time = new Date().toISOString();
  try {
    return await send(until, result => { usage = result; });
  } finally {
    try {
      if (usage) {
        try {
          await settle(reservation, usage);
          cost = usage.cost;
        } catch {
          console.error('WARNING: Claude API spend could not be settled, so the full reservation stays in the budget.');
        }
      }
      if (!usage?.unsent) fs.writeSync(log, JSON.stringify({ time, model, input_tokens: usage?.input ?? null,
        output_tokens: usage?.output ?? null, cost_usd: cost / scale }) + '\n');
      if (usage && usage.cost > reservation) console.error('WARNING: Claude API cost exceeded its reservation. The budget is now off.');
    } finally { fs.closeSync(log); }
  }
}

// Whether a Claude API request could be charged now, without throwing and without taking the lock.
// `minimum` is the smallest reservation the request can need, in nanodollars (the model's reservation
// for an empty prompt). A budget with less than that left cannot pay for any turn.
function availability(minimum = 0) {
  let budget;
  try { budget = readBudget(); }
  catch { return { ok: false, reason: 'Claude API budget file ~/.spar/anthropic-budget.json is invalid or unreadable.', left_usd: null, until: null }; }
  if (!budget || budget.until === off) return { ok: false, reason: 'Claude API has no budget set. ' + setCommand, left_usd: null, until: null };
  const until = new Date(budget.until).toISOString();
  const left = Math.max(0, Math.round(budget.cap_usd * scale) - Math.round(budget.spent_usd * scale)) / scale;
  const remaining = Date.parse(budget.until) - Date.now();
  if (remaining <= 0) return { ok: false, reason: 'Claude API budget has expired. ' + setCommand, left_usd: 0, until };
  if (remaining < requestTimeout) {
    return { ok: false, reason: `Claude API budget expires in less than ${requestTimeout / 1000} seconds. ` + setCommand, left_usd: left, until };
  }
  if (left <= 0) return { ok: false, reason: 'Claude API budget is used up. ' + setCommand, left_usd: 0, until };
  if (Math.round(left * scale) < minimum) {
    return { ok: false, reason: `Claude API budget has ${dollars(left)} left, less than the ${dollars(minimum / scale)} one turn of this player needs. ` +
      setCommand, left_usd: left, until };
  }
  return { ok: true, reason: null, left_usd: left, until };
}

module.exports = { availability, charge, checkRequestWindow, configure, discardStale, dollars, readPrivate, requestTimeout, scale, setLockWait, status };

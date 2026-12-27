'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const { setTimeout: delay } = require('timers/promises');

const { clockText, howLong } = require('./reset-time');

const scale = 1e9; // All model prices, including cache prices, are exact in nanodollars.
// Allow a 128K-token stream at roughly 36 tokens per second, including thinking.
const requestTimeout = 90 * 60 * 1000;
// A turn whose full output allowance does not fit in the budget gets a shorter one, but never below this.
const minimumOutput = 4000;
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
const setCommand = 'Run spar keys budget anthropic --amount <usd> --expires <date>.';
const legacyPaths = () => {
  const dir = path.join(os.homedir(), '.spar');
  return { dir, file: path.join(dir, 'anthropic-budget.json'), lock: path.join(dir, 'anthropic-budget.lock'),
    log: path.join(dir, 'anthropic-spend.log'), provider: 'anthropic', label: 'Claude API', command: setCommand };
};
const validMoney = value => Number.isFinite(value) && value >= 0 && Number.isSafeInteger(Math.round(value * scale));
const dollars = value => '$' + value.toFixed(9).replace(/0+$/, '').replace(/\.$/, '.00');

function checkPrivate(stat) {
  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600) {
    throw new Error('Claude API files must be regular files owned by you with mode 0600.');
  }
}

function openPrivate(file, flags, windows = false) {
  if (windows && process.platform === 'win32') {
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    if (entry) {
      if (!entry.isFile()) throw new Error('Claude API storage requires a private regular file.');
      require('./players').privateWindowsAcl(file);
    }
    return fs.openSync(file, flags | (entry ? 0 : fs.constants.O_EXCL), 0o600);
  }
  // Require working POSIX ownership and mode checks before trusting local credentials.
  if (!process.getuid || !fs.constants.O_NOFOLLOW) {
    throw new Error('Claude API storage requires POSIX file permissions.');
  }
  const fd = fs.openSync(file, flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  try { checkPrivate(fs.fstatSync(fd)); }
  catch (error) { fs.closeSync(fd); throw error; }
  return fd;
}

function readPrivate(file, windows) {
  const fd = openPrivate(file, fs.constants.O_RDONLY, windows);
  try { return fs.readFileSync(fd, 'utf8'); }
  finally { fs.closeSync(fd); }
}

function readBudget(paths) {
  let raw;
  try {
    if (!process.getuid && !fs.lstatSync(paths.file, { throwIfNoEntry: false })) return null;
    raw = readPrivate(paths.file, paths.windows);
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

function balanceText(left, until) {
  const ms = Date.parse(until), now = Date.now();
  if (!Number.isFinite(ms)) return `${dollars(left)} left until ${until}`;
  return `${dollars(left)} left until ${clockText(ms, { now })} (${ms > now ? 'expires' : 'expired'} ${howLong(ms, now)})`;
}

function status({ doctor = false, paths = legacyPaths() } = {}) {
  const title = paths.label + ' budget: ';
  let budget;
  try { budget = readBudget(paths); }
  catch { return title + 'unavailable'; }
  if (!budget || budget.until === off) return title + 'not set';
  const left = Date.now() >= Date.parse(budget.until) ? 0 : Math.max(0, budget.cap_usd - budget.spent_usd);
  const balance = balanceText(left, budget.until);
  return title + (doctor ? balance :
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
function sweepLeftovers(paths) {
  let names;
  try { names = fs.readdirSync(paths.dir); } catch { return; }
  for (const name of names) {
    const folder = path.join(paths.dir, name);
    if (!name.startsWith(path.basename(paths.lock) + '.') ||
        !leftover.test(name.replace(path.basename(paths.lock), 'anthropic-budget.lock'))) continue;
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
  const sleeping = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 4; attempt++) {
    try { fs.renameSync(lockDir, path.join(clearing, 'stale')); return true; }
    catch (error) {
      if (error.code === 'ENOENT') return false;
      if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
      if (attempt === 3) return false;
      Atomics.wait(sleeping, 0, 0, 20);
    }
  }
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

let lastWindowsEperm = null;
// The locks this process holds, by folder, and the tokens of those it could not give back. No call uses an
// abandoned lock any more, but its owner is alive, so only this process may remove it: the next call does.
const heldTokens = new Map();
const abandoned = new Set();

function reclaim(lockDir) {
  const token = lockOwner(lockDir)?.token;
  if (!abandoned.has(token)) return false;
  try { discard(lockDir); } catch { return false; }
  abandoned.delete(token);
  return true;
}

function tryLock(paths) {
  const windows = paths.windows && process.platform === 'win32';
  if (!windows && (!process.getuid || !fs.constants.O_NOFOLLOW)) {
    throw new Error('Claude API storage requires POSIX file permissions.');
  }
  fs.mkdirSync(paths.dir, { mode: 0o700, recursive: true });
  const stat = fs.lstatSync(paths.dir);
  if (!stat.isDirectory() || (!windows && (stat.uid !== process.getuid() || (stat.mode & 0o022)))) {
    throw new Error('Claude API storage directory ~/.spar must be owned by you and writable only by you. If you own it, run chmod 700 ~/.spar.');
  }
  const lockDir = paths.lock;
  // The lock folder is built with its owner record under a unique name and renamed into place, so a
  // lock never exists without an owner. The rename fails while another lock (which has an owner) is there.
  const staging = `${lockDir}.${randomUUID()}.new`;
  const token = randomUUID();
  fs.mkdirSync(staging, { mode: 0o700 });
  try {
    fs.writeFileSync(path.join(staging, 'owner'), JSON.stringify({ pid: process.pid, scope: lockScope(), token }),
      { mode: 0o600, flag: 'wx' });
    fs.renameSync(staging, lockDir);
    heldTokens.set(lockDir, token);
    sweepLeftovers(paths);
    lastWindowsEperm = null;
    return lockDir;
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    // Windows can report EPERM for a collision. The holder may release before we inspect the path.
    lastWindowsEperm = windows && error.code === 'EPERM' ? error : null;
    if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY' && !(windows && error.code === 'EPERM')) throw error;
  }
  if (reclaim(lockDir)) return tryLock(paths);
  clearDeadLock(lockDir);
  return null;
}

const lockedError = (paths) => new Error(paths.label ? `${paths.label} budget is locked. Try again shortly.` : `${path.basename(paths.lock)} is locked. Try again shortly.`);

function deadlineError(paths) {
  if (lastWindowsEperm && !fs.lstatSync(paths.lock, { throwIfNoEntry: false })) {
    const where = paths.label ? 'the ' + paths.label + ' budget folder' : 'the folder for ' + path.basename(paths.lock);
    return Object.assign(new Error('Windows refused access to ' + where + '.', { cause: lastWindowsEperm }), { code: lastWindowsEperm.code });
  }
  return lockedError(paths);
}

function lockSync(paths, wait = lockWait) {
  const deadline = Date.now() + wait;
  const sleeping = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    const lockDir = tryLock(paths);
    if (lockDir) return lockDir;
    if (Date.now() >= deadline) throw deadlineError(paths);
    Atomics.wait(sleeping, 0, 0, 20);
  }
}

async function lock(paths, wait = lockWait) {
  const deadline = Date.now() + wait;
  for (;;) {
    const lockDir = tryLock(paths);
    if (lockDir) return lockDir;
    if (Date.now() >= deadline) throw deadlineError(paths);
    await delay(20);
  }
}

// The whole folder is renamed away first, so the lock is never left ownerless or half removed, even
// when a failed write left a budget.json in it. Every failure is tried again: a refusal by Windows for half a
// second, any other error four times. A lock that still stays is noted, so the next call here removes it.
// A move can take effect and still report an error, and another process may hold the name a moment later. So
// the folder is only moved while its owner record names this very lock: nobody else removes it then, since
// this process is alive. A record that cannot be read is looked at again, never moved blindly.
function unlock(lockDir) {
  const sleeping = new Int32Array(new SharedArrayBuffer(4));
  const token = heldTokens.get(lockDir) ?? lockOwner(lockDir)?.token;
  let problem;
  for (let attempt = 0; ; attempt++) {
    // Looked at before every try and before giving up, so an error always means that this lock is still held.
    const owner = lockOwner(lockDir);
    if (owner ? owner.token !== token : gone(lockDir)) break;
    if (problem && attempt > (['EPERM', 'EACCES', 'EBUSY'].includes(problem.code) ? 50 : 4)) {
      if (token) abandoned.add(token);
      throw problem;
    }
    if (owner || token === undefined) {
      try { discard(lockDir); break; }
      catch (error) { problem = error; }
    } else problem = Object.assign(new Error(`${path.basename(lockDir)} could not be read, so it was not removed.`), { code: 'EBUSY' });
    Atomics.wait(sleeping, 0, 0, 10);
  }
  heldTokens.delete(lockDir);
  abandoned.delete(token);
}

// Whether nothing has this name any more. A folder Windows is just deleting refuses the look and still counts.
function gone(folder) {
  try { return !fs.lstatSync(folder, { throwIfNoEntry: false }); } catch { return false; }
}

function writeBudget(lockDir, budget, paths) {
  const tmp = path.join(lockDir, 'budget.json');
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, JSON.stringify(budget) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, paths.file);
    if (process.platform === 'win32') return;
    // From here the new budget is in place; only its durability is in doubt. A caller that must not
    // apply the same change twice checks `landed`.
    try {
      const parent = fs.openSync(paths.dir, 'r');
      try { fs.fsyncSync(parent); }
      finally { fs.closeSync(parent); }
    } catch (error) { throw Object.assign(error, { landed: true }); }
  } finally {
    try { fs.unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

// Writes a budget where a failure after the new file is in place counts as written. Only durability is in
// doubt then, and repeating the change would count it twice.
function writeBudgetOnce(lockDir, budget, paths) {
  try { writeBudget(lockDir, budget, paths); }
  catch (error) { if (!error.landed) throw error; }
}

const unavailable = message => Object.assign(new Error(message), { budgetUnavailable: true });

// An overrun that settle could not write is saved as one small private file per reservation, next to the
// budget file. It is written without the lock, so it can be saved when the lock or the budget file is what
// failed. The next successful lock applies it to the budget and removes it.
const overrunTag = '.overrun-';
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
// Overruns that could not be saved to a file either, by budget file and then reservation ID. They are kept
// whole in this process and applied by the next successful lock. Another process finds the same record in
// the spend log (see loggedOverruns).
const unrecorded = new Map();

function remember(file, record) {
  if (!unrecorded.has(file)) unrecorded.set(file, new Map());
  unrecorded.get(file).set(record.reservation_id, record);
}

function pendingMarkers(paths) {
  let names;
  try { names = fs.readdirSync(paths.dir); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const prefix = path.basename(paths.file) + overrunTag;
  return names.filter(name => name.startsWith(prefix) && uuidPattern.test(name.slice(prefix.length)))
    .map(name => path.join(paths.dir, name));
}

function writeMarker(paths, record) {
  const target = paths.file + overrunTag + record.reservation_id;
  const staged = `${target}.${randomUUID()}.tmp`;
  try {
    const fd = openPrivate(staged, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, paths.windows);
    try {
      fs.writeFileSync(fd, JSON.stringify(record) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(staged, target);
  } catch (error) {
    try { fs.unlinkSync(staged); } catch { /* nothing was staged */ }
    throw error;
  }
  if (process.platform === 'win32') return;
  try {
    const parent = fs.openSync(paths.dir, 'r');
    try { fs.fsyncSync(parent); }
    finally { fs.closeSync(parent); }
  } catch { /* The file is in place; only its durability is unconfirmed. */ }
}

function readMarker(file, paths) {
  let record;
  try { record = JSON.parse(readPrivate(file, paths.windows)); } catch { /* checked below */ }
  const money = value => Number.isFinite(value) && value >= 0;
  if (!record || record.reservation_id !== path.basename(file).slice(path.basename(paths.file).length + overrunTag.length) ||
      !money(record.reservation) || !money(record.cost) || typeof record.exceeded_bound !== 'boolean') {
    throw unavailable(`${paths.label} has a saved overrun record that cannot be read, so spar refuses calls on this key. ` +
      `Check the budget, then delete the file ${path.basename(file)} in ${paths.dir}.`);
  }
  return record;
}

function removeMarker(file) {
  try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

// Overruns whose settle failed are also written to the spend log (settle_failed, with the whole record in
// nanodollars), so a spar process that never saw the failure can still apply them. A line counts only when
// it is complete and the call really cost more than it reserved. A damaged line is skipped. While the budget
// is being set again (lenient), an unreadable log is ignored so it can never stop the person fixing the budget.
function loggedOverruns(paths, lenient = false) {
  let text;
  try { text = readPrivate(paths.log, paths.windows); }
  catch (error) {
    if (error.code === 'ENOENT' || lenient) return [];
    throw error;
  }
  const records = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"settle_failed"')) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    // Only this key's lines count (both without a key_id for the legacy ledger).
    if (entry?.settle_failed !== true || entry.key_id !== paths.keyId || !uuidPattern.test(entry.reservation_id) || typeof entry.exceeded_bound !== 'boolean' ||
        !Number.isSafeInteger(entry.reservation) || entry.reservation < 0 || !Number.isSafeInteger(entry.cost) || entry.cost < 0) continue;
    if (entry.exceeded_bound || entry.cost > entry.reservation) {
      records.push({ version: 1, reservation_id: entry.reservation_id, reservation: entry.reservation, cost: entry.cost,
        exceeded_bound: entry.exceeded_bound });
    }
  }
  return records;
}

// Applies overruns that settle could not write to the budget (under the lock): saved files, records kept in
// this process and settle_failed lines in the spend log, each once per reservation ID. Files are then removed.
// An overrun already in the budget's list of applied IDs is only removed. Returns how many were applied now.
// With discardIfMissing (the person is setting the budget again) saved records for a budget file that no
// longer exists are deleted, since there is nothing to apply them to.
function reconcile(lockDir, paths, { discardIfMissing = false } = {}) {
  const files = pendingMarkers(paths);
  const held = [...(unrecorded.get(paths.file)?.values() ?? [])];
  const logged = loggedOverruns(paths, discardIfMissing);
  const budget = readBudget(paths);
  if (!budget) {
    if (!files.length && !held.length) return 0;
    if (!discardIfMissing) {
      throw unavailable(`${paths.label} budget file is missing, so an earlier overrun could not be recorded and spar refuses calls on this key. ` + paths.command);
    }
    files.forEach(removeMarker);
    unrecorded.delete(paths.file);
    return 0;
  }
  // The log can replay every historical ID. Keep them with the balance for as long as it exists.
  const applied = new Set(Array.isArray(budget.reconciled) ? budget.reconciled : []);
  const byId = new Map();
  for (const record of [...logged, ...files.map(file => readMarker(file, paths)), ...held]) byId.set(record.reservation_id, record);
  const records = [...byId.values()].filter(record => !applied.has(record.reservation_id));
  if (records.length) {
    let next = budget;
    for (const record of records) {
      next = { ...settled(next, { cost: record.cost, exceededBound: record.exceeded_bound }, record.reservation), until: off };
    }
    next.reconciled = [...applied, ...records.map(record => record.reservation_id)];
    writeBudgetOnce(lockDir, next, paths);
  }
  files.forEach(removeMarker);
  unrecorded.delete(paths.file);
  return records.length;
}

function configure(args, say, paths = legacyPaths()) {
  if (!args.length) return say(status({ paths }));
  let cap, until;
  if (args.length === 1 && args[0] === '--off') {
    until = off;
  } else {
    const flags = new Map([[args[0], args[1]], [args[2], args[3]]]);
    const amount = flags.get('--cap') ?? flags.get('--amount');
    let expiry = flags.get('--until') ?? flags.get('--expires');
    if (flags.has('--expires') && /^\d{4}-\d\d-\d\d$/.test(expiry)) {
      const date = new Date(expiry);
      if (Number.isFinite(+date) && date.toISOString().startsWith(expiry)) expiry = date.toISOString();
    }
    cap = Number(amount);
    const time = Date.parse(expiry);
    if (args.length !== 4 || !/^(?:\d+(?:\.\d{1,9})?|\.\d{1,9})$/.test(amount || '') ||
        !validMoney(cap) || cap <= 0 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(expiry || '') ||
        !Number.isFinite(time) || time <= Date.now()) {
      throw new Error(paths.command + ' Alternatively, use --off.');
    }
    until = new Date(time).toISOString();
  }
  const lockDir = lockSync(paths);
  try {
    // Saved overruns count against the budget before it is set again.
    reconcile(lockDir, paths, { discardIfMissing: true });
    const budget = readBudget(paths);
    if (budget || until !== off) {
      // The list of applied overruns is kept, so a saved record is never counted twice. A budget that starts
      // from nothing counts every logged overrun as belonging to the budget that is gone.
      const reconciled = budget ? budget.reconciled : loggedOverruns(paths, true).map(record => record.reservation_id);
      writeBudget(lockDir, { cap_usd: cap ?? budget.cap_usd, until,
        spent_usd: budget?.spent_usd ?? 0, calls: budget?.calls ?? 0, ...(reconciled?.length && { reconciled }) }, paths);
    }
  } finally { unlock(lockDir); }
  say(status({ paths }));
}

function checkRequestWindow(until, label) {
  if (typeof label !== 'string' || !label.trim()) throw new TypeError('A budget label is required.');
  const remaining = Date.parse(until) - Date.now();
  if (remaining <= 0) throw unavailable(`${label} budget has expired.`);
  if (remaining < requestTimeout) throw unavailable(`${label} budget expires in less than ${requestTimeout / 1000} seconds.`);
}

// Returns what is spent and what to reserve. When the full reservation does not fit, `fit` (optional)
// gives the largest smaller one that fits in what is left, or null when even the shortest turn does not.
function checkBudget(budget, reservation, paths, fit) {
  if (!Number.isSafeInteger(reservation) || reservation <= 0) throw unavailable(`${paths.label} cost bound is unavailable.`);
  if (unrecorded.get(paths.file)?.size || pendingMarkers(paths).length) {
    throw unavailable(`${paths.label} has an overrun waiting to be recorded, so spar refuses further calls on this key until it is. ` + paths.command);
  }
  if (!budget || budget.until === off) throw unavailable(`${paths.label} has no budget set. ` + paths.command);
  try { checkRequestWindow(budget.until, paths.label); }
  catch (error) { throw unavailable(error.message + ' ' + paths.command); }
  const spent = Math.round(budget.spent_usd * scale);
  const left = Math.round(budget.cap_usd * scale) - spent;
  const reserved = reservation > left && fit ? fit(left) ?? reservation : reservation;
  if (!Number.isSafeInteger(reserved) || reserved <= 0 || reserved > left) {
    throw unavailable(`${paths.label} call would exceed the remaining budget. ` + paths.command);
  }
  if (budget.calls === Number.MAX_SAFE_INTEGER) throw unavailable(`${paths.label} call count is exhausted.`);
  return { spent, reserved };
}

// Applies the difference between the actual cost and the reservation to the budget as it is now, so
// requests that ran at the same time all count. An overrun switches the budget off.
// An overrun's reservation ID goes into the budget's list of applied IDs in the same write, so no later
// record of it can count it again. Once that write is in place the budget is settled: a failure to release
// the lock afterwards (Windows can refuse the rename) is not a failed settle and must not be retried or saved.
async function settle(token, usage) {
  const { paths, reservation, reservation_id } = token;
  const lockDir = await lock(paths);
  let written = false;
  try {
    const budget = readBudget(paths);
    if (!budget) throw new Error(`${paths.label} budget file is missing.`);
    const next = settled(budget, usage, reservation);
    if (overran(usage, reservation)) {
      const applied = Array.isArray(budget.reconciled) ? budget.reconciled : [];
      next.reconciled = [...applied, reservation_id];
    }
    writeBudgetOnce(lockDir, next, paths);
    written = true;
  } finally {
    try { unlock(lockDir); } catch (error) { if (!written) throw error; }
  }
}

// The budget after a request ends: its actual cost replaces the reservation, and an overrun switches it off.
function settled(budget, usage, reservation) {
  const spent = Math.round(budget.spent_usd * scale) + usage.cost - reservation;
  return { ...budget, until: usage.exceededBound || usage.cost > reservation ? off : budget.until,
    spent_usd: Math.max(0, spent) / scale, calls: Math.max(0, budget.calls - Number(Boolean(usage.unsent))) };
}

// Waits before the second and third try, in ms. A try that failed before writing changed nothing.
const settleBackoff = [100, 400];

async function settleWithRetry(token, usage) {
  for (let attempt = 0; ; attempt++) {
    try { return await settle(token, usage); }
    catch (error) {
      if (attempt >= settleBackoff.length) throw error;
      await delay(settleBackoff[attempt]);
    }
  }
}

const overran = (usage, reservation) => Boolean(usage) && Boolean(usage.exceededBound || usage.cost > reservation);

// Settles, and if that keeps failing after an overrun, saves the overrun for the next lock.
// Returns whether the budget was settled and, if not, whether the overrun was saved.
async function settleOrSave(token, usage) {
  try {
    await settleWithRetry(token, usage);
    return { settled: true, saved: false };
  } catch {
    if (!overran(usage, token.reservation)) return { settled: false, saved: false };
    const { paths, reservation, reservation_id } = token;
    const record = { version: 1, reservation_id, reservation, cost: usage.cost,
      exceeded_bound: Boolean(usage.exceededBound), time: new Date().toISOString() };
    try {
      writeMarker(paths, record);
      return { settled: false, saved: true };
    } catch {
      remember(paths.file, record);
      return { settled: false, saved: false };
    }
  }
}

// Says only what was written: the budget is never described as off when the off state was not saved.
function reportUnsettled({ paths, reservation }, usage, saved, logWritten = true) {
  if (!overran(usage, reservation)) {
    console.error(`WARNING: ${paths.label} spend could not be settled, so the full reservation stays in the budget.`);
    return;
  }
  const exceeded = usage.cost > reservation ? 'cost' : 'usage';
  if (saved) {
    console.error(`WARNING: ${paths.label} ${exceeded} exceeded its reservation, but the budget could not be updated, so it is not off yet. ` +
      'The overrun is saved, and spar refuses further calls on this key until it is recorded.');
    return;
  }
  if (!logWritten) {
    console.error(`WARNING: ${paths.label} ${exceeded} exceeded its reservation, but the budget could not be updated or saved, so it is not off. ` +
      'The overrun could not be written to the spend log either, so it is kept only in this spar process\'s memory and is lost when ' +
      'this process exits. Spar refuses further calls on this key in this process. Check the budget with this command: ' + paths.command);
    return;
  }
  console.error(`WARNING: ${paths.label} ${exceeded} exceeded its reservation, but the budget could not be updated or saved, so it is not off. ` +
    'The overrun is kept in the memory of this spar process and in the spend log. The next spar call on this key, in this process or ' +
    'another one, applies it, switches the budget off and is refused. Setting the budget again applies it too. ' + paths.command);
}

// Reserve under the ledger lock, send without it, then settle under the same lock.
// Managed keys also hold the registry lock while reserving. No network call holds either lock.
// `send` gets the amount that was reserved, which is less than `full` only when `fit` made it smaller.
async function charge(model, full, prepare, paths = legacyPaths(), withActiveKey, onWarning, fit) {
  // A saved or kept overrun is applied under the lock below, which then refuses the call.
  if (!withActiveKey && !pendingMarkers(paths).length && !unrecorded.get(paths.file)?.size) {
    checkBudget(readBudget(paths), full, paths, fit);
  }
  let send = withActiveKey ? null : prepare();
  const token = { provider: paths.provider, key_id: paths.keyId, reservation_id: randomUUID(), paths, reservation: full };
  let log, until, undo, failed = false, failure, reservation = full;
  // The first error stands. Anything can be thrown, so whether something failed is kept apart from it.
  const fail = error => { if (!failed) failure = error; failed = true; };
  const lockDir = await lock(paths);
  const restore = () => { if (!undo) return; const before = undo; undo = undefined; try { if (lockOwner(lockDir)?.token !== heldTokens.get(lockDir)) throw new Error('The lock could not be confirmed.'); writeBudgetOnce(lockDir, before, paths); } catch (cause) { throw new Error(`${paths.label} budget update failed. One unsent call may be counted.`, { cause }); } };
  try {
    const reserve = () => {
      if (reconcile(lockDir, paths)) {
        throw unavailable(`${paths.label} budget was switched off because an earlier call cost more than it reserved and the budget could not be updated at that time. ` + paths.command);
      }
      const budget = readBudget(paths);
      // The remaining amount is read under the lock, so turns that start together share what is left.
      const { spent, reserved: amount } = checkBudget(budget, full, paths, fit);
      token.reservation = reservation = amount;
      log = openPrivate(paths.log, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND, paths.windows);
      const reserved = { ...budget, spent_usd: (spent + reservation) / scale, calls: budget.calls + 1 };
      try { writeBudget(lockDir, reserved, paths); }
      catch (error) {
        if (!error.landed) throw error;
        // Nothing was sent and we still hold the ledger lock. Undo only this reservation.
        try { writeBudget(lockDir, budget, paths); }
        catch (rollback) {
          if (rollback.landed) throw error;
          throw new Error(`${paths.label} budget update failed. One unsent call may be counted.`, { cause: error });
        }
        throw error;
      }
      until = budget.until;
      undo = budget;
    };
    if (withActiveKey) withActiveKey(reserve);
    else reserve();
  } catch (error) { fail(error); }
  // Nothing was sent when either step failed. The reservation is taken back under the lock, and the lock is
  // given back whatever else fails. The error of the taking back counts most: the budget may be one call off.
  const takeBack = () => {
    if (log !== undefined) { try { fs.closeSync(log); } catch { /* Nothing was written to it. */ } log = undefined; }
    try { restore(); } catch (error) { failure = error; }
  };
  if (failed) takeBack();
  try { unlock(lockDir); }
  catch (error) {
    fail(error);
    takeBack();
    try { unlock(lockDir); } catch { /* The next call in this process removes it. */ }
  }
  if (failed) throw failure;
  let usage, cost = reservation;
  const time = new Date().toISOString();
  try {
    try { send ??= prepare(); }
    catch (error) { usage = { cost: 0, unsent: true }; throw error; }
    return await send(until, result => { usage = result; }, paths.label, reservation);
  } finally {
    let result, logWritten = true;
    try {
      result = usage ? await settleOrSave(token, usage) : null;
      const failed = Boolean(result) && !result.settled;
      if (result?.settled) cost = usage.cost;
      // After a failed settle the budget holds the reservation, but the log keeps the real cost of an overrun.
      const logged = failed && overran(usage, reservation) ? usage.cost : cost;
      // A failed settle also logs the whole record (in nanodollars), so any later spar process can apply the
      // overrun. key_id ties the line to its key, so a log that is ever shared cannot charge another key.
      const record = failed && { settle_failed: true, reservation_id: token.reservation_id, reservation, cost: usage.cost,
        exceeded_bound: Boolean(usage.exceededBound), ...(paths.keyId && { key_id: paths.keyId }) };
      const line = () => JSON.stringify({ time, model, input_tokens: usage?.input ?? null,
        output_tokens: usage?.output ?? null, cost_usd: logged / scale, ...record }) + '\n';
      // The warning comes after the log write, so it only claims a log record that exists. A log write that
      // fails after a failed settle must not hide the warning.
      if (!usage?.unsent) {
        try {
          const entry = line();
          logWritten = fs.writeSync(log, entry) === Buffer.byteLength(entry);
        } catch { logWritten = false; }
      }
    } finally {
      try { fs.closeSync(log); } catch { logWritten = false; }
    }
    if (result && !result.settled) reportUnsettled(token, usage, result.saved, logWritten);
    else if (!logWritten) {
      const warning = `${paths.label} spend log entry is missing or incomplete.`;
      if (onWarning) onWarning(warning);
      else console.error('WARNING: ' + warning);
    }
    if (result?.settled && overran(usage, reservation)) {
      const exceeded = usage.cost > reservation ? 'cost' : 'usage';
      console.error(`WARNING: ${paths.label} ${exceeded} exceeded its reservation. The budget is now off.`);
    }
  }
}

// Whether a Claude API request could be charged now, without throwing and without taking the lock.
// `minimum` is the smallest reservation the request can need, in nanodollars (the model's reservation
// for an empty prompt). A budget with less than that left cannot pay for any turn.
function availability(minimum = 0, paths = legacyPaths(), includeAmounts = false) {
  let budget;
  try { budget = readBudget(paths); }
  catch { return { ...(includeAmounts && { cap_usd: null, spent_usd: null }), ok: false, reason: `${paths.label} budget is invalid or unreadable.`, left_usd: null, until: null }; }
  const amounts = includeAmounts ? { cap_usd: budget?.cap_usd ?? null, spent_usd: budget?.spent_usd ?? null } : {};
  if (!budget || budget.until === off) return { ...amounts, ok: false, reason: `${paths.label} has no budget set. ` + paths.command, left_usd: null, until: null };
  let waiting = Boolean(unrecorded.get(paths.file)?.size);
  try { waiting ||= pendingMarkers(paths).length > 0; } catch { waiting = true; }
  if (waiting) {
    return { ...amounts, ok: false, reason: `${paths.label} budget needs checking because an earlier call cost more than it reserved and was not recorded. ` + paths.command,
      left_usd: 0, until: new Date(budget.until).toISOString() };
  }
  const until = new Date(budget.until).toISOString();
  const left = Math.max(0, Math.round(budget.cap_usd * scale) - Math.round(budget.spent_usd * scale)) / scale;
  const remaining = Date.parse(budget.until) - Date.now();
  if (remaining <= 0) return { ...amounts, ok: false, reason: `${paths.label} budget has expired. ` + paths.command, left_usd: 0, until };
  if (remaining < requestTimeout) {
    return { ...amounts, ok: false, reason: `${paths.label} budget expires in less than ${requestTimeout / 1000} seconds. ` + paths.command, left_usd: left, until };
  }
  if (left <= 0) return { ...amounts, ok: false, reason: `${paths.label} budget is used up. ` + paths.command, left_usd: 0, until };
  if (Math.round(left * scale) < minimum) {
    return { ...amounts, ok: false, reason: `${paths.label} budget has ${dollars(left)} left, less than the ${dollars(minimum / scale)} one turn of this player needs. ` +
      paths.command, left_usd: left, until };
  }
  return { ...amounts, ok: true, reason: null, left_usd: left, until };
}

module.exports = { balanceText, clearDeadLock, discard, lockScope, sweepLeftovers, legacyPaths, lockSync, unlock, availability, charge, checkRequestWindow, configure, discardStale, dollars, minimumOutput, readPrivate, requestTimeout, scale, setLockWait, status };

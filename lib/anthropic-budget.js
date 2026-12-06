'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const scale = 1e9; // All model prices, including cache prices, are exact in nanodollars.
const requestTimeout = 120000;
const off = '1970-01-01T00:00:00.000Z';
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
  catch { return 'Claude API (promo): budget unavailable'; }
  if (!budget || budget.until === off) return 'Claude API (promo): no budget set';
  const left = Date.now() >= Date.parse(budget.until) ? 0 : Math.max(0, budget.cap_usd - budget.spent_usd);
  const balance = `budget ${dollars(left)} left until ${new Date(budget.until).toISOString()}`;
  return 'Claude API (promo): ' + (doctor ? balance :
    `${balance} | cap ${dollars(budget.cap_usd)} | spent ${dollars(budget.spent_usd)}`);
}

function lock() {
  if (!process.getuid || !fs.constants.O_NOFOLLOW) throw new Error('Claude API storage requires POSIX file permissions.');
  fs.mkdirSync(dir(), { mode: 0o700, recursive: true });
  const stat = fs.lstatSync(dir());
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022)) {
    throw new Error('Claude API storage directory ~/.spar must be owned by you and writable only by you. If you own it, run chmod 700 ~/.spar.');
  }
  const lockDir = path.join(dir(), 'anthropic-budget.lock');
  try { fs.mkdirSync(lockDir, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('Claude API budget is locked. If no request or budget command is running, remove ~/.spar/anthropic-budget.lock.');
    throw error;
  }
  return lockDir;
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
  const lockDir = lock();
  try {
    const budget = readBudget();
    if (budget || until !== off) {
      writeBudget(lockDir, { cap_usd: cap ?? budget.cap_usd, until,
        spent_usd: budget?.spent_usd ?? 0, calls: budget?.calls ?? 0 });
    }
  } finally { fs.rmdirSync(lockDir); }
  say(status());
}

function checkRequestWindow(until) {
  const remaining = Date.parse(until) - Date.now();
  if (remaining <= 0) throw new Error('Claude API budget has expired.');
  if (remaining < requestTimeout) throw new Error('Claude API budget expires in less than 120 seconds.');
}

function checkBudget(budget, reservation) {
  if (!budget || budget.until === off) throw new Error('Claude API has no budget set. Run spar players budget anthropic --cap <usd> --until <ISO time>.');
  checkRequestWindow(budget.until);
  const spent = Math.round(budget.spent_usd * scale);
  if (reservation > Math.round(budget.cap_usd * scale) - spent) throw new Error('Claude API call would exceed the remaining budget.');
  if (budget.calls === Number.MAX_SAFE_INTEGER) throw new Error('Claude API call count is exhausted.');
  return spent;
}

async function charge(model, reservation, prepare) {
  checkBudget(readBudget(), reservation);
  const lockDir = lock();
  let log;
  try {
    const budget = readBudget();
    const spent = checkBudget(budget, reservation);
    const send = prepare();
    checkBudget(budget, reservation);
    log = openPrivate(path.join(dir(), 'anthropic-spend.log'),
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND);
    writeBudget(lockDir, { ...budget, spent_usd: (spent + reservation) / scale, calls: budget.calls + 1 });
    let usage, cost = reservation;
    const time = new Date().toISOString();
    try {
      return await send(budget.until, result => { usage = result; });
    } finally {
      if (usage) {
        cost = usage.cost;
        writeBudget(lockDir, { ...budget, until: cost > reservation ? off : budget.until,
          spent_usd: (spent + cost) / scale, calls: budget.calls + Number(!usage.unsent) });
      }
      if (!usage?.unsent) fs.writeSync(log, JSON.stringify({ time, model, input_tokens: usage?.input ?? null,
        output_tokens: usage?.output ?? null, cost_usd: cost / scale }) + '\n');
      if (cost > reservation) console.error('WARNING: Claude API cost exceeded its reservation. The budget is now off.');
    }
  } finally {
    try { if (log !== undefined) fs.closeSync(log); }
    finally { fs.rmdirSync(lockDir); }
  }
}

module.exports = { charge, checkRequestWindow, configure, dollars, readPrivate, requestTimeout, scale, status };

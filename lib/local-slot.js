'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { directory } = require('./api-key-store');

const hash = value => createHash('sha256').update(value).digest('hex');
const host = hash(os.hostname());
function boot() {
  try { return Date.now() - os.uptime() * 1000; }
  catch { return null; }
}
const ttl = 60_000;
const unavailable = () => Object.assign(new Error('Cannot use the local model queue. Check your private spar folder.'),
  { local: true, code: 'local_queue' });

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function dead(owner) {
  if (owner.host_hash !== host || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
  try { process.kill(owner.pid, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  // A stale heartbeat alone never evicts a live process. After reboot the PID may be reused.
  const current = boot();
  return current !== null && Date.now() - owner.heartbeat_at >= ttl &&
    Number.isFinite(owner.boot) && Math.abs(current - owner.boot) > 5000;
}

function remove(file, token) {
  const current = read(file);
  if (!current) return true;
  if (current.token !== token) return false;
  fs.rmSync(file, { force: true });
  return true;
}

// Publish a complete, nonempty lock directory atomically. A competing reaper can only unlink
// the dead owner's unique filename. rmdir cannot remove a successor's nonempty lock.
function unlock(lock, token) {
  remove(path.join(lock, token), token);
  try { fs.rmdirSync(lock); }
  catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
}

function tryLock(dir, owner) {
  const lock = path.join(dir, 'lock');
  const stage = path.join(dir, owner.token);
  fs.mkdirSync(stage, { mode: 0o700 });
  try {
    fs.writeFileSync(path.join(stage, owner.token), JSON.stringify(owner), { mode: 0o600 });
    fs.renameSync(stage, lock);
    return () => unlock(lock, owner.token);
  } catch (error) {
    fs.rmSync(stage, { recursive: true, force: true });
    if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
  }
  try {
    const [token] = fs.readdirSync(lock);
    if (!token) fs.rmdirSync(lock);
    else {
      const other = read(path.join(lock, token));
      if (other && dead(other)) unlock(lock, token);
    }
  } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
}

// The head ticket is itself the lease. Sequence numbers are allocated under the queue lock.
// Ticket paths include a nonce, so cancellation and exit can remove them without waiting.
async function withSlot(base, signal, wait, run) {
  const root = path.join(os.homedir(), '.spar', 'api-keys', 'local-slots');
  const dir = path.join(root, hash(base));
  const token = randomUUID();
  const owner = { pid: process.pid, boot: boot(), host_hash: host, token, acquired_at: null, heartbeat_at: Date.now() };
  let ticket, beat, predecessor;
  const release = () => {
    if (ticket) remove(ticket, token);
  };
  const exit = () => { try { release(); } catch { /* The next waiter can recover this ticket. */ } };
  const write = () => {
    owner.heartbeat_at = Date.now();
    const temp = ticket + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(owner), { mode: 0o600 });
    fs.renameSync(temp, ticket);
  };
  function advance() {
    // Poll the predecessor without rewriting the queue lock on every tick.
    if (predecessor) {
      const previous = read(predecessor);
      if (previous && !dead(previous)) return false;
    }
    const unlockQueue = tryLock(dir, owner);
    if (!unlockQueue) return false;
    try {
      const list = fs.readdirSync(dir).filter(name => /^\d+-.*\.json$/.test(name))
        .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
      if (!ticket) {
        const number = list.length ? parseInt(list.at(-1), 10) + 1 : 1;
        ticket = path.join(dir, number + '-' + token + '.json');
        write();
      }
      for (const name of list) {
        const file = path.join(dir, name);
        if (file === ticket) break;
        const other = read(file);
        if (!other) continue;
        predecessor = file;
        if (name.slice(name.indexOf('-') + 1, -5) !== other.token ||
            !dead(other) || !remove(file, other.token)) return false;
      }
      owner.acquired_at = Date.now();
      write();
      return true;
    } finally { unlockQueue(); }
  }
  process.once('exit', exit);
  try {
    try {
      directory(root, true);
      directory(dir, true);
      while (!advance()) await wait(100);
    } catch (error) {
      if (signal?.aborted || error.local) throw error;
      throw unavailable();
    }
    const lost = new AbortController();
    beat = setInterval(() => {
      try {
        if (read(ticket)?.token !== token) throw unavailable();
        write();
      } catch { lost.abort(unavailable()); }
    }, 10_000);
    return await run(lost.signal);
  } finally {
    clearInterval(beat);
    process.off('exit', exit);
    try { release(); } catch { throw unavailable(); }
  }
}

// Whether a live turn on this machine holds or waits for the endpoint's slot right now. Read-only: it
// never creates the queue folder. A turn from another machine cannot be seen here (the server answers 503).
function held(base) {
  const dir = path.join(os.homedir(), '.spar', 'api-keys', 'local-slots', hash(base));
  try {
    return fs.readdirSync(dir).filter(name => /^\d+-.*\.json$/.test(name))
      .some(name => { const owner = read(path.join(dir, name)); return Boolean(owner) && !dead(owner); });
  } catch { return false; }
}

// Tokens per second. Every rate read or written is held to this range.
const minRate = 0.5, maxRate = 5000;
const clampRate = value => Math.min(maxRate, Math.max(minRate, value));

// The speed file may be old, edited or damaged. Keep only finite positive numbers, clamped to the range.
// Anything else is unknown: the field is left out. No usable rate gives undefined.
function clean(data) {
  const rates = {};
  for (const field of ['prompt', 'output']) {
    const value = data?.[field];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) rates[field] = clampRate(value);
  }
  return Object.keys(rates).length ? rates : undefined;
}

// Only the slot holder writes a sample. Readers may be planning in another process.
function speed(base, sample) {
  const dir = path.join(os.homedir(), '.spar', 'api-keys', 'local-slots', hash(base));
  const file = path.join(dir, 'speed');
  try {
    if (!sample) return clean(read(file));
    const temp = file + '.' + randomUUID();
    fs.writeFileSync(temp, JSON.stringify(sample), { flag: 'wx', mode: 0o600 });
    try { fs.renameSync(temp, file); }
    finally { fs.rmSync(temp, { force: true }); }
  } catch { /* A missing or damaged estimate must never cost a reply. */ }
}

module.exports = { withSlot, held, speed, clampRate };

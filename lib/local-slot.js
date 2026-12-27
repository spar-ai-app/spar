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
 // Line order: a person first, then the factory, then a feeder. A ticket that waited five minutes counts as a person, so nobody waits for ever.
const ranks = { person: 0, factory: 1, feeder: 2 };
const aged = 300_000;
let ownClass = 'person';

// Windows file locks are transient, so retry transient file errors briefly there.
function steady(action) {
  if (process.platform !== 'win32') return action();
  let last;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try { return action(); }
    catch (error) {
      last = error;
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      if (attempt < 49) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  throw last;
}

function classFrom(value, warn) {
  const text = String(value ?? '').trim().toLowerCase();
  if (text === '') return 'person';
  if (Object.hasOwn(ranks, text)) return text;
  warn?.('SPAR_QUEUE_CLASS must be person, factory or feeder. This order waits as feeder.');
  return 'feeder';
}

function setQueueClass(name) {
  if (!Object.hasOwn(ranks, name)) throw new Error('SPAR_QUEUE_CLASS must be person, factory or feeder.');
  ownClass = name;
}

function read(file) {
  try { return JSON.parse(steady(() => fs.readFileSync(file, 'utf8'))); }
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
  steady(() => fs.rmSync(file, { force: true }));
  return true;
}

// Publish a complete, nonempty lock directory atomically. A competing reaper can only unlink
// the dead owner's unique filename. rmdir cannot remove a successor's nonempty lock.
function unlock(lock, token) {
  remove(path.join(lock, token), token);
  try { steady(() => fs.rmdirSync(lock)); }
  catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
}

function tryLock(dir, owner) {
  const lock = path.join(dir, 'lock');
  const stage = path.join(dir, owner.token);
  steady(() => fs.mkdirSync(stage, { mode: 0o700 }));
  try {
    steady(() => fs.writeFileSync(path.join(stage, owner.token), JSON.stringify(owner), { mode: 0o600 }));
    fs.renameSync(stage, lock);
    return () => unlock(lock, owner.token);
  } catch (error) {
    steady(() => fs.rmSync(stage, { recursive: true, force: true }));
    if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
  }
  try {
    const [token] = fs.readdirSync(lock);
    if (!token) fs.rmdirSync(lock);
    else {
      const other = read(path.join(lock, token));
      if (other && dead(other)) unlock(lock, token);
    }
  } catch (error) {
    if (['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) return;
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) return;
    throw error;
  }
}

// The head ticket is itself the lease. Sequence numbers are allocated under the queue lock.
// Ticket paths include a nonce, so cancellation and exit can remove them without waiting.
async function withSlot(base, signal, wait, run) {
  const root = path.join(os.homedir(), '.spar', 'api-keys', 'local-slots');
  const dir = path.join(root, hash(base));
  const token = randomUUID();
  const owner = { pid: process.pid, boot: boot(), host_hash: host, token, acquired_at: null, heartbeat_at: Date.now(), queue_class: ownClass, queued_at: Date.now() };
  let ticket, beat, holder, running;
  const release = () => {
    if (ticket) remove(ticket, token);
  };
  const exit = () => { try { release(); } catch { /* The next waiter can recover this ticket. */ } };
  const write = (target = ticket) => {
    owner.heartbeat_at = Date.now();
    const temp = target + '.tmp';
    steady(() => fs.writeFileSync(temp, JSON.stringify(owner), { mode: 0o600 }));
    steady(() => fs.renameSync(temp, target));
  };
  function advance() {
    // While that turn still runs, no look under the lock is needed.
    if (running) {
      const previous = read(running);
      if (previous && !dead(previous) && previous.acquired_at) return false;
    }
    const unlockQueue = tryLock(dir, owner);
    if (!unlockQueue) return false;
    try {
      const list = fs.readdirSync(dir).filter(name => /^\d+-.*\.json$/.test(name))
        .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
      if (!ticket) {
        const number = list.length ? parseInt(list.at(-1), 10) + 1 : 1;
        const target = path.join(dir, number + '-' + token + '.json');
        write(target);
        ticket = target;
      }
      const ownNumber = parseInt(path.basename(ticket), 10);
      const noted = [];
      for (const name of list) {
        const file = path.join(dir, name);
        if (file === ticket) continue;
        const number = parseInt(name, 10);
        let other;
        try {
          other = read(file);
        } catch (error) {
          if (number < ownNumber) throw error;
          // A ticket that cannot be read now may be the running turn, so nobody takes the line.
          if (!(error instanceof SyntaxError)) return false;
          noted.push({ number, legacy: true });
          continue;
        }
        if (other === undefined) continue;
        if (typeof other !== 'object' || other === null || Array.isArray(other)) {
          if (number < ownNumber) throw unavailable();
          noted.push({ number, legacy: true });
          continue;
        }
        if (name.slice(name.indexOf('-') + 1, -5) !== other.token) {
          if (number < ownNumber) return false;
          noted.push({ number, legacy: true });
          continue;
        }
        if (dead(other)) {
          if (!remove(file, other.token)) return false;
          continue;
        }
        noted.push({
          number,
          acquired: Boolean(other.acquired_at),
          token: other.token,
          file,
          legacy: !(typeof other.queue_class === 'string' && Object.hasOwn(ranks, other.queue_class)) || !Number.isFinite(other.queued_at),
          queue_class: other.queue_class,
          queued_at: other.queued_at
        });
      }
      const heldTicket = noted.find(entry => entry.acquired);
      if (heldTicket) {
        running = heldTicket.file;
        holder = heldTicket.token;
        return false;
      }
      running = undefined;
      // An older spar waits for every lower number, so while one is in the line everybody goes by number.
      if (noted.some(entry => entry.legacy)) {
        if (noted.some(entry => entry.number < ownNumber)) return false;
      } else {
        const now = Date.now();
        const ownRank = now - owner.queued_at >= aged ? 0 : ranks[owner.queue_class];
        for (const entry of noted) {
          const rank = now - entry.queued_at >= aged ? 0 : ranks[entry.queue_class];
          if (rank < ownRank || (rank === ownRank && entry.number < ownNumber)) return false;
        }
      }
      try {
        owner.acquired_at = Date.now();
        write();
      } catch (error) {
        owner.acquired_at = null;
        throw error;
      }
      return true;
    } finally { unlockQueue(); }
  }
  process.once('exit', exit);
  try {
    try {
      directory(root, true);
      directory(dir, true);
      let seenHolder;
      while (!advance()) {
        const moved = seenHolder !== undefined && holder !== undefined && holder !== seenHolder;
        if (holder !== undefined) seenHolder = holder;
        await wait(100, moved);
      }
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
    const progress = state => {
      owner.state = state;
      try { write(); } catch { /* A ticket update error must not break a live reply. */ }
    };
    return await run(lost.signal, progress);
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

// Read-only view of the live slot holder's state and how many live turns wait behind it.
function line(base) {
  const dir = path.join(os.homedir(), '.spar', 'api-keys', 'local-slots', hash(base));
  let playing = null, waiting = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/^\d+-.*\.json$/.test(name)) continue;
      let owner;
      try { owner = read(path.join(dir, name)); } catch { continue; }
      if (!owner || dead(owner)) continue;
      if (owner.acquired_at) {
        if (owner.state === 'waiting') waiting++;
        else playing = owner.state === 'writing' ? 'writing' : 'started';
      } else waiting++;
    }
  } catch { return { playing: null, waiting: 0 }; }
  return { playing, waiting };
}

const finite = value => typeof value === 'number' && Number.isFinite(value);

function readHealth(base) {
  const file = path.join(os.homedir(), '.spar', 'api-keys', 'local-slots', hash(base), 'health');
  let data;
  try { data = read(file); } catch { data = undefined; }
  return {
    answered_at: finite(data?.answered_at) ? data.answered_at : null,
    failures: finite(data?.failures) && data.failures >= 0 ? Math.floor(data.failures) : 0,
    failed_at: finite(data?.failed_at) ? data.failed_at : null,
  };
}

function writeHealth(base, data) {
  const root = path.join(os.homedir(), '.spar', 'api-keys', 'local-slots');
  const dir = path.join(root, hash(base));
  const file = path.join(dir, 'health');
  try {
    directory(root, true);
    directory(dir, true);
    const temp = file + '.' + randomUUID();
    fs.writeFileSync(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    try { fs.renameSync(temp, file); }
    finally { fs.rmSync(temp, { force: true }); }
  } catch { /* A health file error must never cost a reply. */ }
}

function answered(base) {
  const current = readHealth(base);
  writeHealth(base, { ...current, answered_at: Date.now(), failures: 0 });
}

function noReply(base) {
  const now = Date.now();
  const current = readHealth(base);
  const failures = current.failures + 1;
  writeHealth(base, { ...current, failures, failed_at: now });
  return failures;
}

function condition(base) {
  const { answered_at, failures, failed_at } = readHealth(base);
  const stuck = failures >= 2;
  const retry_at = stuck && failed_at !== null
    ? failed_at + Math.min(60, 10 * 2 ** (failures - 2)) * 60_000
    : null;
  return { answered_at, failures, failed_at, stuck, retry_at };
}

module.exports = { withSlot, held, speed, clampRate, answered, noReply, condition, line, classFrom, setQueueClass };

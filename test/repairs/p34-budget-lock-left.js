'use strict';
// A budget lock that cannot be given back must not stay for as long as the program runs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-p34-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
const { charge, configure, lockScope, lockSync, setLockWait, unlock } = require('../../lib/anthropic-budget.js');

const real = { rename: fs.renameSync, close: fs.closeSync };
const eio = () => Object.assign(new Error('EIO'), { code: 'EIO' });
let count = 0;

function setUp() {
  const dir = path.join(home, String(++count));
  fs.mkdirSync(dir, { mode: 0o700 });
  const paths = { dir, file: path.join(dir, 'anthropic-budget.json'), lock: path.join(dir, 'anthropic-budget.lock'),
    log: path.join(dir, 'anthropic-spend.log'), label: 'Test', command: 'x', windows: true };
  configure(['--amount', '10', '--expires', '2099-01-01'], () => {}, paths);
  const seen = { sent: 0 };
  const prepare = () => async (until, setUsage) => {
    seen.sent++;
    setUsage({ cost: 5e8, input: 1, output: 2 });
    return 'ok';
  };
  const left = () => { const { spent_usd, calls } = JSON.parse(fs.readFileSync(paths.file, 'utf8')); return { spent_usd, calls }; };
  return { paths, seen, prepare, left };
}

// Runs one charge and never throws. locks: how often moving the lock away fails. budgets: which writes of the
// budget file fail, counted from 1.
async function pay({ paths, prepare }, { locks = 0, budgets = [], withKey } = {}) {
  let writes = 0;
  const result = {};
  fs.renameSync = (from, to) => {
    if (from === paths.lock && locks > 0) { locks--; throw eio(); }
    if (to === paths.file && budgets.includes(++writes)) throw eio();
    return real.rename(from, to);
  };
  try { result.value = await charge('m', 1e9, prepare, paths, withKey); }
  catch (error) { result.error = error; }
  finally { fs.renameSync = real.rename; }
  return result;
}

(async () => {
  setLockWait(200);
  const paid = { spent_usd: 0.5, calls: 1 }, unpaid = { spent_usd: 0, calls: 0 };

  { // One short failure: the call goes through.
    const t = setUp();
    const first = await pay(t, { locks: 1 });
    assert.equal(first.error, undefined, 'one short failure must not stop the call: ' + first.error?.message);
    assert.equal(first.value, 'ok');
    assert.equal(t.seen.sent, 1);
    assert.deepEqual(t.left(), paid);
    assert.equal(fs.existsSync(t.paths.lock), false);
  }
  { // The lock stays: nothing is sent or counted, and the next call of this process works.
    const t = setUp();
    const first = await pay(t, { locks: Infinity });
    assert.equal(first.error?.code, 'EIO');
    assert.equal(t.seen.sent, 0);
    assert.deepEqual(t.left(), unpaid);
    assert.equal(fs.existsSync(t.paths.lock), true);
    // Removing the old lock may fail once more.
    const second = await pay(t, { locks: 1 });
    assert.equal(second.error, undefined, 'the next call in the same process must work: ' + second.error?.message);
    assert.equal(t.seen.sent, 1);
    assert.deepEqual(t.left(), paid);
  }
  { // The lock comes free at the last try, after the reservation was taken back.
    const t = setUp();
    const first = await pay(t, { locks: 5 });
    assert.equal(first.error?.code, 'EIO');
    assert.deepEqual(t.left(), unpaid);
    assert.equal(fs.existsSync(t.paths.lock), false, 'the lock must be tried once more at the end');
  }
  { // Taking the reservation back fails as well: that is what the caller reads, and the lock is still given back.
    const t = setUp();
    const first = await pay(t, { locks: 5, budgets: [2] });
    assert.match(String(first.error?.message), /One unsent call may be counted/);
    assert.equal(first.error.cause?.code, 'EIO');
    assert.equal(t.seen.sent, 0);
    assert.equal(fs.existsSync(t.paths.lock), false, 'a failed taking back must not keep the lock');
  }
  { // The same when the failure came before the lock was given back.
    const t = setUp();
    const first = await pay(t, { locks: Infinity, budgets: [2], withKey: reserve => { reserve(); throw new Error('registry'); } });
    assert.match(String(first.error?.message), /One unsent call may be counted/, 'the unlock error must not hide it');
    const second = await pay(t);
    assert.equal(second.error, undefined, 'the next call in the same process must work: ' + second.error?.message);
  }
  { // A spend log that cannot be closed does not keep the reservation or the lock.
    const t = setUp();
    let log;
    fs.closeSync = fd => {
      if (fd === log) { log = undefined; real.close(fd); throw eio(); }
      return real.close(fd);
    };
    const open = fs.openSync;
    fs.openSync = (file, ...rest) => { const fd = open(file, ...rest); if (file === t.paths.log) log = fd; return fd; };
    let first;
    try { first = await pay(t, { withKey: reserve => { reserve(); throw new Error('registry'); } }); }
    finally { fs.closeSync = real.close; fs.openSync = open; }
    assert.equal(first.error?.message, 'registry');
    assert.deepEqual(t.left(), unpaid);
    assert.equal(fs.existsSync(t.paths.lock), false);
  }
  { // A move that took effect and still reported an error: the lock another process took since is not touched.
    const t = setUp();
    const lock = lockSync(t.paths);
    const other = { pid: process.pid, scope: lockScope(), token: 'other' };
    fs.renameSync = (from, to) => {
      if (from !== lock) return real.rename(from, to);
      fs.renameSync = real.rename;
      real.rename(from, to);
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, 'owner'), JSON.stringify(other));
      throw eio();
    };
    try { unlock(lock); } finally { fs.renameSync = real.rename; }
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(lock, 'owner'), 'utf8')), other);
    // A lock in use by this very process is not taken over either.
    const next = await pay(t);
    assert.match(String(next.error?.message), /locked/);
    assert.equal(t.seen.sent, 0);
  }
  { // The same, but the other process takes the free name only while this one waits before its next try.
    const t = setUp();
    const lock = lockSync(t.paths);
    const take = () => { fs.mkdirSync(lock); fs.writeFileSync(path.join(lock, 'owner'), JSON.stringify({ pid: process.pid, scope: lockScope(), token: 'other' })); };
    const wait = Atomics.wait;
    let waited = 0;
    Atomics.wait = (...args) => { if (!waited++ && !fs.existsSync(lock)) take(); return wait(...args); };
    fs.renameSync = (from, to) => {
      real.rename(from, to);
      if (from === lock) { fs.renameSync = real.rename; throw eio(); }
    };
    try { unlock(lock); } finally { fs.renameSync = real.rename; Atomics.wait = wait; }
    assert.equal(waited, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(lock, 'owner'), 'utf8')).token, 'other', 'the lock of another process must stay');
  }
  { // The last try takes effect and reports an error, and another process has reserved money since: its
    // reservation stays, and this call goes on, because its own lock is given back.
    const t = setUp();
    let tries = 0;
    fs.renameSync = (from, to) => {
      if (from !== t.paths.lock || ++tries > 5) return real.rename(from, to);
      if (tries === 5) {
        real.rename(from, to);
        fs.mkdirSync(from);
        fs.writeFileSync(path.join(from, 'owner'), JSON.stringify({ pid: process.pid, scope: lockScope(), token: 'other' }));
        const budget = JSON.parse(fs.readFileSync(t.paths.file, 'utf8'));
        fs.writeFileSync(t.paths.file, JSON.stringify({ ...budget, spent_usd: budget.spent_usd + 2, calls: budget.calls + 1 }));
        // The other process is done before this call settles.
        setImmediate(() => fs.rmSync(from, { recursive: true }));
      }
      throw eio();
    };
    try { await charge('m', 1e9, () => async (until, setUsage) => { await new Promise(done => setTimeout(done, 20)); setUsage({ cost: 5e8, input: 1, output: 2 }); }, t.paths); }
    finally { fs.renameSync = real.rename; }
    assert.deepEqual(t.left(), { spent_usd: 2.5, calls: 2 }, "another process's reservation must stay");
  }
  { // Whatever is thrown, also nothing at all, stops the call before it is sent.
    const t = setUp();
    let thrown = 'nothing';
    try { await charge('m', 1e9, t.prepare, t.paths, reserve => { reserve(); throw null; }); } catch (error) { thrown = error; }
    assert.equal(thrown, null);
    assert.equal(t.seen.sent, 0);
    assert.deepEqual(t.left(), unpaid);
  }
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => { fs.rmSync(home, { recursive: true, force: true }); });

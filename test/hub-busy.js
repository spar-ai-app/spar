'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { openHub, addAccount, whenUnlocked, oneWait } = require('../lib/hub/store');
const { importCanonical } = require('../lib/hub/import');
const { electronPath } = require('../lib/websync-status');

const notice = 'Warning: spar is waiting for the hub database lock';
const writeLock = 'BEGIN IMMEDIATE';
// Keeps readers out too, as a hub being recovered or closed by its last writer does.
const everyLock = 'PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE; COMMIT; BEGIN IMMEDIATE';

module.exports = function testHubBusy(ok) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-hub-busy-'));
  const flags = process.execArgv.filter(arg => arg === '--experimental-sqlite');
  const env = { ...process.env, SPAR_HUB_DIR: dir, SPAR_PLAYER: undefined, NO_COLOR: '1' };
  // stderr goes to a file, which the lock holder watches.
  const log = path.join(dir, 'stderr');
  const node = (args, extra) => {
    const fd = fs.openSync(log, 'w');
    let result;
    try {
      result = spawnSync(process.execPath, [...flags, ...args],
        { env: { ...env, ...extra }, encoding: 'utf8', stdio: ['ignore', 'pipe', fd], timeout: 60000 });
    } finally { fs.closeSync(fd); }
    return { ...result, stderr: fs.readFileSync(log, 'utf8') };
  };
  const cli = (...args) => node([path.join(__dirname, '../bin/spar.js'), ...args]);
  const wait = new Int32Array(new SharedArrayBuffer(4));

  // Runs work while another process holds the lock that sql takes. The holder lets go once work has said
  // that it waits, so a slow start cannot miss the lock. 30 s is only the limit when it never says so.
  function whileLocked(sql, work) {
    const ready = path.join(dir, 'locked');
    fs.rmSync(ready, { force: true });
    fs.rmSync(log, { force: true });
    const holder = spawn(process.execPath, [...flags, '-e', `
      const fs = require('node:fs');
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(${JSON.stringify(path.join(dir, 'spar.db'))});
      db.exec(${JSON.stringify(sql)});
      fs.writeFileSync(${JSON.stringify(ready)}, '');
      const said = () => {
        try { return fs.readFileSync(${JSON.stringify(log)}, 'utf8').includes(${JSON.stringify(notice)}); }
        catch { return false; }
      };
      for (const end = Date.now() + 30000; Date.now() < end && !said();) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
      db.exec('COMMIT');
      db.close();
    `], { stdio: 'ignore' });
    try {
      for (const end = Date.now() + 10000; !fs.existsSync(ready);) {
        assert.ok(Date.now() < end, 'the lock holder did not start');
        Atomics.wait(wait, 0, 0, 20);
      }
      return work();
    } finally { holder.kill(); }
  }

  const passed = result => {
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stderr, /^Warning: spar is waiting for the hub database lock on .*spar\.db/m);
    return JSON.parse(result.stdout);
  };

  try {
    let db = openHub(dir);
    addAccount(db, 'chatgpt', 'Garden');
    db.close();

    assert.deepEqual(passed(whileLocked(writeLock, () => cli('grant', 'Garden', 'global'))), { granted: true });
    ok('spar grant waits for a locked hub and names the lock');

    // While grant waits, another account takes over the label: the one that has it when the hub is free counts.
    db = openHub(dir);
    addAccount(db, 'chatgpt', 'Orchard');
    db.close();
    const swapped = whileLocked(`${writeLock}; UPDATE provider_accounts SET label = 'Old' WHERE label = 'Orchard'`, () => cli('grant', 'Orchard', 'global'));
    assert.notEqual(swapped.status, 0);
    assert.match(swapped.stderr, /Orchard/);
    ok('spar grant looks an account up only after the wait');

    const listed = passed(whileLocked(everyLock, () => cli('account', 'list')));
    assert.deepEqual(listed.accounts.map(account => account.label), ['Garden', 'Old']);
    const match = whileLocked(everyLock, () => cli('history', 'match', 'no-such-match'));
    assert.match(match.stderr, /waiting for the hub database lock/);
    assert.match(match.stderr, /Unknown match/);
    ok('reads wait for a locked hub');

    db = openHub(dir);
    db.prepare("INSERT INTO conversations VALUES ('plum', NULL, 'Plum', '2026-01-01', '2026-01-01')").run();
    db.prepare(`INSERT INTO matches VALUES ('plum', 'chat', '{"status":"finished"}')`).run();
    db.close();
    passed(whileLocked(writeLock, () => cli('history', 'match', 'plum', '--delete', '--confirm')));
    ok('deleting a match waits for a locked hub');

    // spar-app hides what its spar commands print, so signin waits for the hub before it starts spar-app.
    const app = path.join(dir, 'app');
    for (const name of [electronPath(app), path.join(app, 'tools', 'spar-websync.js')]) {
      fs.mkdirSync(path.dirname(name), { recursive: true });
      fs.writeFileSync(name, '');
    }
    fs.mkdirSync(path.join(dir, '.spar'), { mode: 0o700 });
    fs.writeFileSync(path.join(dir, '.spar', 'websync-state.json'),
      JSON.stringify({ accounts: [{ provider: 'chatgpt', label: 'Garden', paused: true }] }), { mode: 0o600 });
    const signin = whileLocked(writeLock, () => node(['-e', `
      const { runSync } = require(${JSON.stringify(path.join(__dirname, '../lib/websync-status'))});
      process.exitCode = runSync(['signin', 'chatgpt', 'Garden'], { home: ${JSON.stringify(dir)}, spawn: () => {
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(${JSON.stringify(path.join(dir, 'spar.db'))});
        db.exec('BEGIN IMMEDIATE; ROLLBACK');
        db.close();
        console.log('spar-app started');
        return { status: 0 };
      } });
    `], { SPAR_APP_DIR: app }));
    assert.equal(signin.status, 0, signin.stderr + signin.stdout);
    assert.ok(signin.stderr.includes(notice), signin.stderr);
    assert.match(signin.stdout, /spar-app started/);
    ok('spar sync signin names the lock and starts spar-app when the hub is free');

    const file = path.join(dir, 'empty.jsonl');
    fs.writeFileSync(file, '');
    assert.equal(passed(whileLocked(writeLock, () => cli('history', 'import', file, '--as', 'Garden'))).status, 'completed');
    ok('spar history import waits for a locked hub');

    // The lock can also be taken between two conversations of one import.
    const source = path.join(dir, 'one.jsonl');
    fs.writeFileSync(source, JSON.stringify({ type: 'project', id: 'p', name: 'Orchard' }) + '\n' +
      JSON.stringify({ type: 'conversation', id: 'c', project_id: 'p', title: 'Pears' }) + '\n');
    db = openHub(dir);
    try {
      const exec = db.exec.bind(db);
      let refused = 0;
      db.exec = sql => {
        if (sql === 'BEGIN IMMEDIATE' && !refused++) throw Object.assign(new Error('database is locked'), { errcode: 5 });
        return exec(sql);
      };
      const result = importCanonical(db, source, null, true);
      assert.equal(result.status, 'completed', JSON.stringify(result.problems));
      assert.ok(refused > 1);
    } finally { db.close(); }
    ok('an import waits for a lock taken while it runs');

    db = openHub(dir);
    try {
      const exec = db.exec.bind(db);
      db.exec = sql => {
        if (sql === 'COMMIT') {
          throw Object.assign(new Error('The hub database is still locked.'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
        }
        return exec(sql);
      };
      const result = oneWait(() => importCanonical(db, source, null, true), 150);
      assert.equal(result.status, 'failed');
      assert.match(result.problems[0].message, /still locked/);
    } finally { db.close(); }
    ok('an import that gives up on a lock says so');

    assert.throws(() => whenUnlocked(() => { throw Object.assign(new Error('database is locked'), { errcode: 5 }); }, 200),
      error => error.errcode === 5 && /still locked.*lock on .*spar\.db/.test(error.message));
    ok('a lock held past the wait is named in the error');

    // One command has one waiting time, however many writes it makes.
    const busy = () => { throw Object.assign(new Error('database is locked'), { errcode: 5 }); };
    let tries = 0;
    oneWait(() => {
      assert.throws(() => whenUnlocked(busy), /still locked/);
      assert.throws(() => whenUnlocked(() => { tries++; busy(); }), /still locked/);
      oneWait(() => assert.throws(() => whenUnlocked(() => { tries++; busy(); }), /still locked/));
    }, 150);
    assert.equal(tries, 2, 'a later write waited again after the time was used up');
    ok('all waits of one command share one time');

    // Another connection takes the lock after the first receipt and keeps it past the wait.
    db = openHub(dir);
    const { DatabaseSync } = require('node:sqlite');
    const other = new DatabaseSync(path.join(dir, 'spar.db'));
    try {
      db.exec('PRAGMA busy_timeout = 0');
      const exec = db.exec.bind(db);
      db.exec = sql => {
        if (sql === 'BEGIN IMMEDIATE' && !other.isTransaction) other.exec('BEGIN IMMEDIATE');
        return exec(sql);
      };
      const result = oneWait(() => importCanonical(db, source, null, true), 150);
      assert.equal(result.status, 'failed');
      assert.match(result.problems[0].message, /still locked/);
      assert.equal(result.problems.at(-1).code, 'receipt_not_saved');
    } finally { other.close(); db.close(); }
    ok('an import blocked to the end still reports why, without its receipt');
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 }); }
};

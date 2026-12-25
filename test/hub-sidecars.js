'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

function linkCounts(dir, windows) {
  require('../lib/run').IS_WIN = windows;
  const { openHub, openHubReadOnly } = require('../lib/hub/store');
  const database = path.join(dir, 'spar.db');
  const files = new Set([dir, database, database + '-wal', database + '-shm']);
  const original = fs.lstatSync;
  const players = require('../lib/players');
  const acl = players.privateWindowsAcl;
  const chmod = fs.chmodSync;
  const failures = [];
  let target, links, reads, outcome, checked;
  players.privateWindowsAcl = file => {
    if (file !== target) return acl(file);
    checked = true;
    if (outcome === 'wide') throw Object.assign(new Error('Wide ACL'), { code: 'SPAR_PRIVATE_ACL' });
  };
  fs.chmodSync = (file, mode) => {
    if (file !== target) return chmod(file, mode);
    assert.equal(mode, 0o600);
    checked = true;
  };
  fs.lstatSync = (file, options) => {
    const stat = original(file === target ? database : file, options);
    if (!windows && files.has(file)) stat.mode &= options?.bigint ? ~0o077n : ~0o077;
    if (file === target) {
      reads++;
      if (outcome && reads > 1) {
        if (outcome === 'gone') throw Object.assign(new Error('Gone'), { code: 'ENOENT' });
        stat.ino += options?.bigint ? 1n : 1;
        if (!windows && outcome === 'wide' && !checked) stat.mode |= 0o044;
        return stat;
      }
      stat.nlink = options?.bigint ? BigInt(links) : links;
    }
    return stat;
  };
  try {
    openHub(dir, { recover: false }).close();
    for (const open of [openHub, openHubReadOnly]) {
      for (const suffix of ['', '-wal', '-shm']) {
        target = database + suffix;
        const attempt = () => open(dir, { recover: false }).close();
        for (links of [2, 0]) {
          for (outcome of suffix && !links ? ['gone', 'private', 'wide', null] : [null]) {
            reads = 0;
            checked = false;
            try {
              if (!outcome) {
                assert.throws(attempt, suffix ? /Hub sidecar must be/ : /Hub database/);
                assert.equal(reads, suffix && !links ? 3 : 1);
              } else {
                if (outcome === 'wide' && windows) assert.throws(attempt, { code: 'SPAR_PRIVATE_ACL' });
                else if (outcome === 'wide' && open === openHubReadOnly) assert.throws(attempt, /private permissions/);
                else attempt();
                // Windows checks again after icacls. POSIX writers check again after opening.
                const extra = windows ? outcome !== 'gone' : open === openHub;
                assert.equal(reads, extra ? 3 : 2);
                if (windows) assert.equal(checked, outcome !== 'gone');
                else assert.equal(checked, outcome === 'wide' && open === openHub);
              }
            } catch (error) {
              failures.push([open.name, suffix, links, outcome, reads, error.message.split('\n')[0]]);
            }
          }
        }
      }
    }
    assert.deepEqual(failures, []);
  } finally {
    fs.lstatSync = original;
    fs.chmodSync = chmod;
    players.privateWindowsAcl = acl;
  }
}

function simulate(dir) {
  require('../lib/run').IS_WIN = true;
  process.env.SystemRoot = 'C:\\Windows';
  const account = 'PC\\' + os.userInfo().username;
  let target, scenario, calls;
  cp.spawnSync = (exe, [file]) => {
    if (exe.endsWith('whoami.exe')) return { status: 0, stdout: account };
    assert.ok(exe.endsWith('icacls.exe'), exe);
    let wide = false;
    if (file === target) {
      calls++;
      if (scenario === 'gone') fs.unlinkSync(file);
      const replace = scenario === 'churn' || scenario === 'swap' || (scenario === 'late' && calls === 2) ||
        (calls === 1 && !['gone', 'same'].includes(scenario));
      if (replace) {
        // Keep the old inode allocated so the replacement always has a distinct identity.
        fs.renameSync(file, file + '.' + calls);
        fs.writeFileSync(file, '');
      }
      if (scenario === 'gone' || (replace && !['success', 'swap'].includes(scenario))) return { status: 1, stderr: 'File not found' };
      wide = !replace && scenario !== 'private';
    }
    const grants = account + ':(F)' + (wide ? '\n Everyone:(R)' : '');
    return { status: 0, stdout: file + ' ' + grants + '\n\nSuccessfully processed 1 files; Failed processing 0 files\n' };
  };
  const store = require('../lib/hub/store');
  const players = require('../lib/players');
  linkCounts(dir, true);
  const failures = [];
  for (const open of [store.openHub, store.openHubReadOnly]) {
    for (const suffix of ['-wal', '-shm']) {
      target = path.join(dir, 'spar.db' + suffix);
      for (const [mode, count] of Object.entries({ gone: 1, private: 2, same: 1, wide: 2, late: 3, churn: 3, swap: 3, success: 2 })) {
        scenario = mode;
        calls = 0;
        players.clearWindowsAclCacheForTest();
        fs.writeFileSync(target, '');
        const attempt = () => open(dir, { recover: false }).close();
        try {
          if (mode === 'gone' || mode === 'private') attempt();
          else assert.throws(attempt, error => error.code === 'SPAR_PRIVATE_ACL' &&
            (mode === 'churn' ? error.aclReason === 'icacls.exe exit 1' :
              mode === 'swap' ? error.aclReason === 'file replaced' : error.grant?.name === 'Everyone'));
          assert.equal(calls, count);
        } catch (error) {
          failures.push([open.name, suffix, mode, calls, error.code, error.message.split('\n')[0]]);
        }
        for (const end of ['', '.1', '.2', '.3']) fs.rmSync(target + end, { force: true });
      }
    }
  }
  assert.deepEqual(failures, []);
  target = path.join(dir, 'spar.db');
  for (const open of [store.openHub, store.openHubReadOnly]) {
    for (scenario of ['gone', 'private']) {
      players.clearWindowsAclCacheForTest();
      calls = 0;
      fs.writeFileSync(target, '', { mode: 0o600 });
      assert.throws(() => open(dir, { recover: false }).close(), { code: 'SPAR_PRIVATE_ACL' });
      assert.equal(calls, 1);
      fs.rmSync(target + '.1', { force: true });
      fs.rmSync(target, { force: true });
    }
  }

  target = path.join(dir, 'spar.db-wal');
  fs.writeFileSync(target, '');
  scenario = 'private';
  calls = 0;
  const { checkWindowsFile } = require('../lib/hub/windows-file');
  const clock = process.hrtime.bigint;
  const now = clock();
  process.hrtime.bigint = () => now;
  try {
    checkWindowsFile(target);
    assert.equal(calls, 2);
    checkWindowsFile(target);
    assert.equal(calls, 2);
  } finally { process.hrtime.bigint = clock; }
  fs.unlinkSync(target);
  os.homedir = () => dir;
  const pending = path.join(dir, '.spar', 'history-pending');
  fs.mkdirSync(pending, { recursive: true, mode: 0o700 });
  const hash = require('node:crypto').createHash('sha256').update(fs.realpathSync(dir)).digest('hex');
  target = path.join(pending, hash + '-a.jsonl');
  fs.writeFileSync(target, '');
  scenario = 'gone';
  calls = 0;
  let recovery;
  store.openHub(dir, { onMatchRecovery: result => { recovery = result; } }).close();
  assert.equal(calls, 1);
  assert.deepEqual(recovery, {});

  const device = 'a'.repeat(32);
  target = path.join(dir, 'sync-' + device + '.dpapi');
  fs.writeFileSync(target, '');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const keys = require('../lib/hub/sync-keystore').keystore(dir);
  assert.throws(() => keys.get({ device }), { code: 'ENOENT' });

  // A pending deletion can report zero links on either side of icacls.
  scenario = 'same';
  const original = fs.lstatSync;
  for (const moment of [1, 2]) {
    fs.writeFileSync(target, '');
    calls = 0;
    let reads = 0;
    fs.lstatSync = (file, options) => {
      if (file === target) reads++;
      const stat = original(file, options);
      if (file === target && reads === moment) {
        stat.nlink = 0n;
        fs.unlinkSync(file);
      }
      return stat;
    };
    try {
      assert.throws(() => keys.get({ device }), { code: 'ENOENT' });
      assert.equal(calls, moment - 1);
      assert.equal(reads, moment + 1);
    } finally { fs.lstatSync = original; }
  }
}

function writer(dir) {
  const { openHub } = require('../lib/hub/store');
  let db;
  process.on('message', message => {
    if (message === 'open') {
      db = openHub(dir, { recover: false });
      process.send('ready');
    } else {
      db.close();
      if (message === 'finish') process.disconnect();
    }
  });
}

async function concurrent(dir) {
  const { openHub } = require('../lib/hub/store');
  openHub(dir, { recover: false }).close();
  const child = cp.fork(__filename, ['writer', dir]);
  const done = require('node:events').once(child, 'exit');
  const original = fs.lstatSync;
  let opens = 0, failure;
  child.on('message', () => {
    // Start the last close between the real SHM lookup and the ACL check.
    // Both processes finish this round before either starts the next one.
    let sent = false;
    fs.lstatSync = (file, ...args) => {
      const stat = original(file, ...args);
      if (!sent && file === path.join(dir, 'spar.db-shm')) {
        sent = true;
        child.send(opens === 29 ? 'finish' : 'close');
      }
      return stat;
    };
    try {
      openHub(dir, { recover: false }).close();
      assert.ok(sent);
      if (++opens < 30) child.send('open');
    } catch (error) {
      failure = error;
      child.kill();
    } finally { fs.lstatSync = original; }
  });
  child.send('open');
  const status = await done;
  if (failure) throw failure;
  assert.deepEqual(status, [0, null]);
  assert.equal(opens, 30);
}

async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-sidecars-'));
  try {
    cp.execFileSync(process.execPath, [...process.execArgv, __filename, 'links', path.join(root, 'links')]);
    await concurrent(path.join(root, 'real'));
    cp.execFileSync(process.execPath, [...process.execArgv, __filename, 'simulate', path.join(root, 'fake')]);
    console.log('Windows sidecar checks and 30 concurrent hub opens per process');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

if (process.argv[2] === 'simulate') simulate(process.argv[3]);
else if (process.argv[2] === 'links') linkCounts(process.argv[3], false);
else if (process.argv[2] === 'writer') writer(process.argv[3]);
else run();

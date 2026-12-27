'use strict';

// The lock for the saved Gemini sign-in and the Gemini probe, after a process was killed while holding it.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { lockGeminiFile } = require('../lib/connector-gemini');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-gemini-lock-'));
if (process.platform === 'win32') require('../lib/players').privateWindowsStorage(root);
const name = '.token-refresh.lock';
const lock = path.join(root, name), recovery = lock + '.recovering';
const old = (file, minutes) => { const time = new Date(Date.now() - minutes * 60_000); fs.utimesSync(file, time, time); };
const busy = file => assert.throws(() => lockGeminiFile(root, name), error => error.code === 'GEMINI_LOCK_BUSY' && error.message.endsWith(file));
const free = message => {
  let release;
  try { release = lockGeminiFile(root, name); }
  catch (error) { assert.fail(message + ': ' + error.message); }
  assert.equal(fs.readFileSync(lock, 'utf8'), process.pid + ' ' + os.hostname() + '\n');
  assert.equal(fs.existsSync(recovery), false, message);
  release();
  assert.equal(fs.existsSync(lock), false, message);
};
// A process that takes the lock and is killed at once.
const killed = () => {
  spawnSync(process.execPath, ['-e', `require(${JSON.stringify(require.resolve('../lib/connector-gemini'))}).lockGeminiFile(${JSON.stringify(root)}, ${JSON.stringify(name)});
    process.kill(process.pid, 'SIGKILL');`]);
  assert.ok(fs.existsSync(lock), 'the killed process left its lock');
};

const failures = [];
const test = (title, run) => {
  try { run(); console.log('  ok  ' + title); }
  catch (error) { failures.push(title); console.error('  FAILED  ' + title + '\n' + error.stack); }
  fs.rmSync(lock, { force: true });
  fs.rmSync(recovery, { recursive: true, force: true });
};
try {
  test('a lock whose owner was just killed is taken over at once', () => { killed(); free('killed owner'); });
  test('a leftover recovery folder does not block for good', () => {
    killed();
    fs.mkdirSync(recovery, { mode: 0o700 });
    old(recovery, 2);
    free('leftover recovery folder');
  });
  test('an old lock without an owner is taken over', () => { fs.writeFileSync(lock, '', { mode: 0o600 }); old(lock, 31); free('old empty lock'); });
  test('live, foreign, new and unfinished locks stay busy', () => {
    const release = lockGeminiFile(root, name);
    old(lock, 60);
    busy(lock);
    release();
    for (const text of ['', '2147483647 another-computer\n']) {
      fs.writeFileSync(lock, text, { mode: 0o600 });
      if (text) old(lock, 60);
      busy(lock);
      assert.equal(fs.readFileSync(lock, 'utf8'), text);
    }
    fs.rmSync(lock);
    killed();
    fs.mkdirSync(recovery, { mode: 0o700 });
    busy(recovery);
    assert.ok(fs.existsSync(recovery), 'a recovery in progress is left alone');
  });
  test('a process that lost its recovery folder does not remove the lock', () => {
    killed();
    const kill = process.kill;
    let moved = false, failure;
    process.kill = () => {
      process.kill = kill;
      try {
        // Another process takes over between the owner check and the removal.
        fs.renameSync(recovery, recovery + '-moved');
        fs.mkdirSync(recovery, { mode: 0o700 });
        moved = true;
      } catch (err) {
        failure = err;
      }
      // The owner counts as dead even if its number is in use again.
      throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
    };
    try {
      try {
        busy(recovery);
      } finally {
        process.kill = kill;
        if (failure) throw failure;
      }
      assert.ok(moved, 'the other process took over');
      assert.ok(fs.existsSync(lock) && fs.existsSync(recovery));
    } finally {
      fs.rmSync(recovery + '-moved', { recursive: true, force: true });
    }
  });
  test('a creator that was suspended never holds the lock together with another process', () => {
    const write = fs.writeFileSync;
    let second;
    fs.writeFileSync = (...args) => {
      // The creator sleeps for 31 minutes before it writes its owner line, and another process takes the lock.
      fs.writeFileSync = write;
      if (fs.existsSync(lock)) old(lock, 31);
      second = lockGeminiFile(root, name);
      return write(...args);
    };
    try { busy(lock); } finally { fs.writeFileSync = write; }
    assert.ok(second, 'the other process took the lock');
    assert.equal(fs.readFileSync(lock, 'utf8'), process.pid + ' ' + os.hostname() + '\n', 'the second lock is intact');
    assert.deepEqual(fs.readdirSync(root), [name], 'no file is left over');
    second();
    assert.equal(fs.existsSync(lock), false);
  });
  test("another process's new recovery folder is not taken for the old one", () => {
    killed();
    const text = fs.readFileSync(lock, 'utf8');
    fs.mkdirSync(recovery, { mode: 0o700 });
    old(recovery, 2);
    const lstat = fs.lstatSync;
    fs.lstatSync = (file, ...rest) => {
      const stat = lstat(file, ...rest);
      if (file === recovery) {
        // Another process clears the old folder and starts its own recovery right after this check.
        fs.lstatSync = lstat;
        fs.rmdirSync(recovery);
        fs.mkdirSync(recovery, { mode: 0o700 });
      }
      return stat;
    };
    try { busy(recovery); } finally { fs.lstatSync = lstat; }
    assert.equal(fs.readFileSync(lock, 'utf8'), text, 'the lock is left alone');
    assert.ok(fs.existsSync(recovery), 'the fresh folder is still in place');
    fs.rmdirSync(recovery);
    assert.deepEqual(fs.readdirSync(root), [name], 'no folder is left over');
  });
  test('a killed recovery leaves a marker that another process can clear', () => {
    killed();
    const child = spawnSync(process.execPath, ['-e', `
      const fs = require('node:fs');
      const unlink = fs.unlinkSync;
      fs.unlinkSync = file => {
        if (file === ${JSON.stringify(lock)}) process.kill(process.pid, 'SIGKILL');
        return unlink(file);
      };
      require(${JSON.stringify(require.resolve('../lib/connector-gemini'))}).lockGeminiFile(${JSON.stringify(root)}, ${JSON.stringify(name)});
    `]);
    assert.equal(fs.readdirSync(recovery).length, 1, String(child.stderr));
    old(recovery, 2);
    free('killed recovery');
  });
  test('a live recovery paused just before unlink keeps exclusive ownership', () => {
    killed();
    const unlink = fs.unlinkSync;
    let second;
    fs.unlinkSync = file => {
      if (file === lock) {
        fs.unlinkSync = unlink;
        old(recovery, 2);
        try { second = lockGeminiFile(root, name); }
        catch (error) { assert.equal(error.code, 'GEMINI_LOCK_BUSY'); }
      }
      return unlink(file);
    };
    let first;
    try {
      first = lockGeminiFile(root, name);
      assert.equal(second, undefined, 'a second process also acquired the lock');
    } finally { fs.unlinkSync = unlink; first?.(); second?.(); }
  });
  test('a folder without hard links is named in the error', () => {
    const link = fs.linkSync;
    fs.linkSync = () => { throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' }); };
    try {
      assert.throws(() => lockGeminiFile(root, name), error => error.message.includes(root + ' must be on a file system with hard links'));
    } finally { fs.linkSync = link; }
    assert.deepEqual(fs.readdirSync(root), [], 'no file is left over');
  });
  test('a failed clean-up after recovery gives the lock back', () => {
    killed();
    const rmdir = fs.rmdirSync;
    fs.rmdirSync = (file, ...rest) => {
      if (String(file).startsWith(recovery)) throw Object.assign(new Error('clean-up refused'), { code: 'EPERM' });
      return rmdir(file, ...rest);
    };
    try { assert.throws(() => lockGeminiFile(root, name), /clean-up refused/); }
    finally { fs.rmdirSync = rmdir; }
    assert.equal(fs.existsSync(lock), false, 'the lock was given back');
    fs.rmSync(recovery, { recursive: true });
    free('after a failed clean-up');
  });
  test('a failed pending write does not blame hard links', () => {
    const write = fs.writeFileSync;
    fs.writeFileSync = () => { throw Object.assign(new Error('read only'), { code: 'EPERM' }); };
    try { assert.throws(() => lockGeminiFile(root, name), error => error.message === 'read only'); }
    finally { fs.writeFileSync = write; }
  });
  test('a recovery folder that vanishes at once means busy', () => {
    killed();
    const mkdir = fs.mkdirSync;
    fs.mkdirSync = (file, ...rest) => {
      const made = mkdir(file, ...rest);
      if (file === recovery) fs.rmdirSync(recovery);
      return made;
    };
    try { busy(recovery); } finally { fs.mkdirSync = mkdir; }
    assert.ok(fs.existsSync(lock));
  });
} finally { fs.rmSync(root, { recursive: true, force: true }); }
if (failures.length) process.exitCode = 1;

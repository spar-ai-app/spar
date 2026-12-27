'use strict';

// Private JSON files in ~/.spar that several spar processes read and change: owner-only access, one writer
// at a time, and a replace in one step so a reader never sees half a file.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { clearDeadLock, discard, lockScope, sweepLeftovers } = require('./anthropic-budget');

const sleeping = new Int32Array(new SharedArrayBuffer(4));
// Windows refuses to rename a file, or a folder with a file in it, while another process has that file
// open, and readers and waiting writers do. That takes a moment, so try again: 50 more times, 10 ms apart.
function whenFree(rename) {
  for (let attempt = 0; ; attempt++) {
    try { return rename(); }
    catch (error) {
      if (attempt === 50 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      Atomics.wait(sleeping, 0, 0, 10);
    }
  }
}

// name is the file (usage for ~/.spar/usage.json) and what the messages call it. attempts is how often a
// writer tries for the lock, 10 ms apart: by default 2 seconds, twice what a holder can spend on refused
// renames (its save and giving the lock back). help is added to the message about a damaged file.
function privateJson(home, name, { attempts = 200, help = '' } = {}) {
  const damaged = () => Object.assign(new Error(`Invalid spar ${name} file.${help && ' ' + help}`), { damaged: true });
  const dir = path.join(home, '.spar');
  const file = path.join(dir, name + '.json');
  const lock = file + '.lock';
  function validateDirectory() {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.uid !== process.getuid() || stat.mode & 0o022))) {
      throw new Error(`spar ${name} requires an owner-controlled ~/.spar directory.`);
    }
  }
  function validateFile(stat) {
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.uid !== process.getuid() || stat.mode & 0o077))) {
      throw new Error(`spar ${name} requires a private ~/.spar/${name}.json file.`);
    }
  }
  function read() {
    let fd;
    try {
      validateDirectory();
      validateFile(fs.lstatSync(file));
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      validateFile(fs.fstatSync(fd));
      const contents = fs.readFileSync(fd, 'utf8');
      let data;
      try { data = JSON.parse(contents); } catch { throw damaged(); }
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw damaged();
      return data;
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw error;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  // The lock is a folder that is renamed into place with its owner already in it, so a crash never leaves a
  // lock that names nobody. An earlier spar makes the folder first: while such a lock is new it is left
  // alone, and clearDeadLock removes it once it is old.
  function tryLock() {
    if (!fs.lstatSync(lock, { throwIfNoEntry: false })) {
      const staging = `${lock}.${randomUUID()}.new`;
      fs.mkdirSync(staging, { mode: 0o700 });
      try {
        fs.writeFileSync(path.join(staging, 'owner'), JSON.stringify({ pid: process.pid, scope: lockScope(), token: randomUUID() }), { mode: 0o600, flag: 'wx' });
        fs.renameSync(staging, lock);
        return true;
      } catch (error) {
        fs.rmSync(staging, { recursive: true, force: true });
        // Another process took the lock first. Windows reports that as EPERM.
        if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY' && !(process.platform === 'win32' && error.code === 'EPERM')) throw error;
      }
    }
    clearDeadLock(lock);
    return false;
  }
  function release() {
    whenFree(() => discard(lock));
    sweepLeftovers({ dir, lock });
  }
  // change(data) edits the current contents while the lock is held. Its result is returned. With repair, a
  // damaged file is replaced: change gets an empty object and true.
  function update(change, { repair = false } = {}) {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    validateDirectory();
    const until = performance.now() + attempts * 10;
    for (let attempt = 0; !tryLock(); attempt++) {
      if (attempt === attempts || performance.now() >= until) {
        if (tryLock()) break;
        throw new Error(`spar could not update ${name} because ~/.spar/${name}.json.lock is still held. If no spar process is using it, remove the lock folder and retry.`);
      }
      Atomics.wait(sleeping, 0, 0, 10);
    }
    const temp = path.join(lock, name + '.json');
    try {
      let data, repaired = false;
      try { data = read(); }
      catch (error) {
        if (!repair || !error.damaged) throw error;
        data = {};
        repaired = true;
      }
      const result = change(data, repaired);
      fs.writeFileSync(temp, JSON.stringify(data) + '\n', { mode: 0o600, flag: 'wx' });
      whenFree(() => fs.renameSync(temp, file));
      return result;
    } finally {
      release();
    }
  }
  return { read, update, damaged };
}

module.exports = { privateJson, whenFree };

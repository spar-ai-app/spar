'use strict';

// A worker runs from a private copy of the installed files, so that what it loads later, and every
// process it starts, is the version it started with. One copy for each worker start, never shared.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pidAlive } = require('../active');

const installChanged = 'SPAR_INSTALL_CHANGED';
const holders = 'holders'; // one empty file for each process that uses the copy, named by its id
const grace = 60 * 60 * 1000;
const copyName = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const here = path.resolve(__dirname, '..', '..');
const folder = () => path.join(os.homedir(), '.spar', 'worker-code');
let said = false;

function privateFolder() {
  const dir = folder();
  if (process.getuid) {
    // Who may write to ~/.spar can put another folder in the place of this one, however private it is.
    const base = path.dirname(dir);
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    const { uid, mode } = fs.statSync(base);
    if (uid !== process.getuid() || (mode & 0o022)) {
      throw Object.assign(new Error('Another user could replace the worker code folder.'), { code: 'EACCES' });
    }
  }
  if (process.platform === 'win32') require('../players').privateWindowsStorage(dir);
  else fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw Object.assign(new Error('The worker code folder must be private.'), { code: 'EACCES' });
  }
  return dir;
}

function copyFiles(from, to, root, above = []) {
  fs.mkdirSync(to, { mode: 0o700 });
  const realFrom = fs.realpathSync(from);
  if (realFrom !== root && !realFrom.startsWith(root + path.sep)) {
    throw Object.assign(new Error('A linked folder leaves the install or loops.'), { code: 'ELOOP' });
  }
  const chain = [...above, realFrom];
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    let kind = entry;
    if (entry.isSymbolicLink()) {
      try {
        kind = fs.statSync(source);
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ELOOP') continue;
        throw error;
      }
    }
    if (kind.isDirectory()) {
      if (entry.isSymbolicLink()) {
        const real = fs.realpathSync(source);
        if (!real.startsWith(root + path.sep) || chain.includes(real)) {
          throw Object.assign(new Error('A linked folder leaves the install or loops.'), { code: 'ELOOP' });
        }
      }
      copyFiles(source, target, root, chain);
    } else if (kind.isFile()) {
      if (entry.isSymbolicLink() && !fs.realpathSync(source).startsWith(root + path.sep)) {
        throw Object.assign(new Error('A linked folder leaves the install or loops.'), { code: 'ELOOP' });
      }
      fs.writeFileSync(target, fs.readFileSync(source), { mode: 0o600, flag: 'wx' });
    }
  }
}

// Removes copies nobody uses. Letting go of the last dead holder starts the hour of grace.
function sweep(dir, now = Date.now()) {
  for (const name of fs.readdirSync(dir).filter(entry => copyName.test(entry))) {
    const copy = path.join(dir, name);
    try {
      const held = path.join(copy, holders);
      const ids = fs.existsSync(held) ? fs.readdirSync(held) : [];
      if (ids.some(id => pidAlive(Number(id)))) continue;
      if (ids.length) {
        for (const id of ids) fs.rmSync(path.join(held, id), { force: true });
        fs.utimesSync(copy, new Date(now), new Date(now));
      } else if (now - fs.lstatSync(copy).mtimeMs >= grace) {
        fs.rmSync(copy, { recursive: true, force: true, maxRetries: 3 });
      }
    } catch { /* another spar is at it, or the next sweep does it */ }
  }
}

// unchanged() is false when the install is no longer the one the caller read.
function copyInstall(root, unchanged) {
  const dir = privateFolder();
  sweep(dir);
  const copy = path.join(dir, randomUUID());
  try {
    fs.mkdirSync(path.join(copy, holders), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(copy, holders, String(process.pid)), '', { mode: 0o600 });
    fs.writeFileSync(path.join(copy, 'package.json'), fs.readFileSync(path.join(root, 'package.json')), { mode: 0o600 });
    const installRoot = fs.realpathSync(root);
    for (const name of ['bin', 'lib']) {
      if (fs.existsSync(path.join(root, name))) copyFiles(path.join(root, name), path.join(copy, name), installRoot);
    }
    if (!unchanged()) throw new Error('changed');
    return copy;
  } catch (error) {
    try { fs.rmSync(copy, { recursive: true, force: true }); } catch { /* swept later */ }
    if (unchanged()) throw error;
    throw Object.assign(new Error('The installed files changed while they were copied.'), { code: installChanged });
  }
}

// The folder a worker starts from: a copy, or the install itself when none can be made.
function workerRoot(root, unchanged, { candidate, say }) {
  try { return copyInstall(root, unchanged); }
  catch (error) {
    if (error.code === installChanged) {
      if (candidate) throw error;
    } else if (!said) {
      said = true;
      say(`could not copy the installed files (${error.code ?? 'unknown'}), so the server reads them from the install. Restart it after you update spar.`);
    }
    return root;
  }
}

// From the front to its worker. A rename needs no free space, and if it fails the front still holds the copy.
function handOver(copy, pid) {
  try { fs.renameSync(path.join(copy, holders, String(process.pid)), path.join(copy, holders, String(pid))); }
  catch { /* the install itself, or still held by the front */ }
}

// Starts the worker of a copy with start() and hands the copy over. Without a process nothing uses the
// copy, and the front would hold it for as long as it lives, so it goes. The install itself stays.
function startFrom(from, root, start) {
  let child;
  try { return child = start(); }
  finally {
    if (child?.pid) handOver(from, child.pid);
    else if (from !== root) {
      try { fs.rmSync(from, { recursive: true, force: true, maxRetries: 3 }); } catch { /* swept later */ }
    }
  }
}

// For a process that outlives the worker that started it. Outside a copy it does nothing.
function hold(pid, copy = here) {
  try { if (fs.existsSync(path.join(copy, holders))) fs.writeFileSync(path.join(copy, holders, String(pid)), '', { mode: 0o600 }); }
  catch { /* the hour of grace covers it */ }
}

module.exports = { installChanged, folder, copyInstall, workerRoot, startFrom, handOver, hold, sweep };

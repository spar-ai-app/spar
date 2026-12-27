'use strict';

// Codex sign-in files. Contents stay in memory or in private files and are never printed.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { whenFree } = require('./private-json');

function readCodexAuth(file, purpose = 'Image generation') {
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error();
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error();
      return fs.readFileSync(fd);
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`${purpose} requires a readable Codex auth.json file.`);
  }
}

function saveCodexAuth(file, copy, original, accept = () => true) {
  const updated = readCodexAuth(copy);
  if (!updated || updated.equals(original) || !accept(updated)) return;
  const stage = path.join(path.dirname(file), `.spar-auth-${randomBytes(16).toString('hex')}`);
  const fd = fs.openSync(stage, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, updated); }
    finally { fs.closeSync(fd); }
    // Keep a newer sign-in or a sign-out made while Codex was running. Look again on every try.
    whenFree(() => { if (readCodexAuth(file)?.equals(original)) fs.renameSync(stage, file); });
  } finally { fs.rmSync(stage, { force: true }); }
}

// Only a refresh of the same account may replace the saved sign-in.
function sameAccount(original) {
  const account = bytes => {
    try {
      const { tokens } = JSON.parse(bytes);
      return typeof tokens?.account_id === 'string' && tokens.account_id
        && [tokens.refresh_token, tokens.access_token].every(token => typeof token === 'string' && token)
        ? tokens.account_id : null;
    } catch { return null; }
  };
  const id = account(original);
  return updated => id !== null && account(updated) === id;
}

// The spar that made the copy, so another one never removes it from a turn that still runs.
const OWNER = 'spar-owner.pid';
// Only a missing owner file or a process that is certainly gone counts as ended.
function ownerEnded(home) {
  let pid;
  try { pid = Number(fs.readFileSync(path.join(home, OWNER), 'utf8')); }
  catch (error) { return error.code === 'ENOENT'; }
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

function hasFresh(dir) {
  for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
    const entry = path.join(dir, name.name);
    const stat = fs.lstatSync(entry);
    if (stat.isDirectory()) {
      if (hasFresh(entry)) return true;
    } else if (Date.now() - stat.mtimeMs <= 24 * 60 * 60 * 1000) return true;
  }
  return false;
}

// A copy survives only when spar was killed outright. Remove those older than a day.
function sweepCopies() {
  const homes = [];
  try {
    const temp = os.tmpdir();
    for (const name of fs.readdirSync(temp, { withFileTypes: true })) {
      if (name.isDirectory() && name.name.startsWith('spar-connector-')) homes.push(path.join(temp, name.name, 'codex'));
    }
  } catch { /* the temp folder cannot be listed */ }
  try {
    const probes = path.join(os.homedir(), '.spar', 'probes');
    for (const probe of fs.readdirSync(probes, { withFileTypes: true })) {
      if (!probe.isDirectory()) continue;
      try {
        for (const turn of fs.readdirSync(path.join(probes, probe.name), { withFileTypes: true })) {
          if (turn.isDirectory() && turn.name.startsWith('turn-')) homes.push(path.join(probes, probe.name, turn.name, 'codex'));
        }
      } catch { /* missing turn level */ }
    }
  } catch { /* missing probes folder */ }
  for (const home of homes) {
    try {
      if (!fs.lstatSync(home).isDirectory()) continue;
      let ended = false;
      try { ended = ownerEnded(home); } catch { ended = false; }
      let fresh = true;
      try { fresh = hasFresh(home); } catch { fresh = true; }
      let hasOwner = false;
      try { hasOwner = fs.lstatSync(path.join(home, OWNER)).isFile(); } catch { hasOwner = false; }
      const file = path.join(home, 'auth.json');
      let staleAuth = false;
      try {
        const stat = fs.lstatSync(file);
        staleAuth = stat.isFile() && Date.now() - stat.mtimeMs > 24 * 60 * 60 * 1000;
      } catch { staleAuth = false; }
      if (ended && !fresh && hasOwner) { dropHome(home); continue; }
      if (staleAuth && ended) {
        let held = false;
        try {
          for (const name of fs.readdirSync(home)) {
            if (!name.startsWith('auth.json.')) continue;
            const entry = path.join(home, name);
            try {
              const stat = fs.lstatSync(entry);
              if (!stat.isDirectory() && Date.now() - stat.mtimeMs > 24 * 60 * 60 * 1000) {
                try { remove(entry); } catch { held = true; }
              }
            } catch { /* gone */ }
          }
        } catch { held = true; }
        if (!held) try { remove(file); } catch { /* gone */ }
      }
    } catch { /* gone, or not ours */ }
  }
}

const copies = new Map();

// Windows can refuse a deletion for a moment, so try again for a short time.
const remove = (target, options) => whenFree(() => fs.rmSync(target, { force: true, ...options }));
const dropHome = home => { for (const name of fs.readdirSync(home)) if (name !== OWNER) remove(path.join(home, name), { recursive: true }); remove(home, { recursive: true }); };

// spar is ending. Stop Codex first, so it cannot write a copy again, then give every copy back.
function returnCopies() {
  try { require('./run').killRunning(); }
  finally {
    for (const home of [...copies.keys()]) {
      try { returnCodexAuth(home); } catch { /* exiting */ }
      // The whole home goes: a Codex stopped while saving can leave the sign-in in a file beside auth.json.
      // codexConnectorHome makes this folder new for one turn, so it is never the owner's own.
      try { dropHome(home); } catch { /* exiting */ }
    }
  }
}

// Give an isolated Codex home the owner's sign-in. A link is best, because Codex then refreshes the real
// file. Windows refuses file links without Developer Mode or admin rights, so copy the file there. A hard
// link needs no rights, but Codex 0.180 refuses to save a refreshed sign-in through one.
function shareCodexAuth(home, source) {
  const auth = path.resolve(source || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json');
  const target = path.join(home, 'auth.json');
  try { return fs.symlinkSync(auth, target, 'file'); }
  catch (error) { if (process.platform !== 'win32' || error.code !== 'EPERM') throw error; }
  let file = auth;
  try { file = fs.realpathSync(auth); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const original = readCodexAuth(file, 'This Codex turn');
  if (!original) return; // Signed out, or signed in through the system keyring. Codex reports it.
  // Close the folder to everyone else before the sign-in goes in.
  require('./players').privateWindowsAcl(home, true);
  try { sweepCopies(); } catch { /* the temp folder cannot be listed */ }
  fs.writeFileSync(path.join(home, OWNER), String(process.pid), { mode: 0o600 });
  copies.set(home, { file, target, original });
  // Without a signal listener Ctrl-C ends Node with no 'exit' event, and the copy would stay.
  require('./active').releaseOnExit(returnCopies, { ctrlBreak: true });
  fs.writeFileSync(target, original, { mode: 0o600, flag: 'wx' });
}

// Call once Codex has stopped. Saves a refreshed sign-in and deletes the copy, also when saving fails.
function returnCodexAuth(home) {
  const copy = copies.get(home);
  if (!copy) return;
  copies.delete(home);
  try { saveCodexAuth(copy.file, copy.target, copy.original, sameAccount(copy.original)); }
  finally {
    try { remove(copy.target); }
    finally {
      if (!copies.size) require('./active').forget(returnCopies);
    }
  }
}

module.exports = { readCodexAuth, saveCodexAuth, shareCodexAuth, returnCodexAuth };

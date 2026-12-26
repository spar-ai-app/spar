'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline/promises');

const directory = () => path.join(os.homedir(), '.spar');
const file = () => path.join(directory(), 'STOP');
const lockFile = () => path.join(directory(), 'STOP.lock');
const auditFile = () => path.join(directory(), 'stop-audit.jsonl');
// Every path a player must not write: the folder entry (renaming or removing it clears the stop) and the files in it.
const paths = () => ({ directory: directory(), files: [file(), lockFile(), auditFile()] });
const clean = value => value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ').trim();
const unreadable = { when: 'unknown', reason: 'stop record unavailable' };

function state() {
  try {
    const dir = fs.lstatSync(directory(), { throwIfNoEntry: false });
    if (!dir) return null;
    if (!dir.isDirectory()) return unreadable;
    const stat = fs.lstatSync(file(), { bigint: true, throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile() || stat.nlink !== 1n) return unreadable;
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    const fd = fs.openSync(file(), O_RDONLY | (O_NOFOLLOW || 0) | (O_NONBLOCK || 0));
    let record;
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) return unreadable;
      record = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } finally { fs.closeSync(fd); }
    const { when, reason } = record;
    if (!Number.isFinite(Date.parse(when)) || typeof reason !== 'string') return unreadable;
    return { when: new Date(when).toISOString(), reason: clean(reason) };
  } catch { return unreadable; }
}

function message(record) {
  return record ? `spar is stopped (since ${record.when}, ${record.reason}). Run spar stop --clear to resume.` : 'spar is running.';
}

function check() {
  const record = state();
  if (record) throw Object.assign(new Error(message(record)), { code: 'SPAR_STOPPED', expose: true });
}

function watch(onStop) {
  const timer = setInterval(() => {
    try { check(); }
    catch (error) { clearInterval(timer); onStop(error); }
  }, 2000);
  timer.unref();
  return () => clearInterval(timer);
}

function syncDirectory() {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(directory(), 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function writeRecord(target, flags, fields) {
  const fd = fs.openSync(target, flags, 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify({ who: os.userInfo().username, when: new Date().toISOString(), ...fields }) + '\n');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

async function command(args) {
  if (args[0] === '--clear' && args.length === 1) {
    if (!process.stdin.isTTY) throw new Error('Clearing the stop requires an interactive terminal.');
    const current = state();
    if (!current) return console.log(message(null));
    if (!fs.lstatSync(directory()).isDirectory()) throw new Error('Cannot verify the stop directory.');
    const original = fs.lstatSync(file(), { bigint: true });
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    try {
      if (await rl.question('Type resume to clear the stop: ') !== 'resume') throw new Error('Stop left in place.');
    } finally { rl.close(); }
    // A second confirmation must never remove a newer stop.
    const { lockSync, unlock } = require('./anthropic-budget');
    const lock = lockSync({ dir: directory(), lock: lockFile(), windows: true });
    try {
      const now = fs.lstatSync(file(), { bigint: true });
      if (now.dev !== original.dev || now.ino !== original.ino || now.ctimeNs !== original.ctimeNs) throw new Error('Stop changed. Confirm again.');
      const audit = auditFile();
      const stat = fs.lstatSync(audit, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Cannot verify the stop audit file.');
      const { O_APPEND, O_CREAT, O_WRONLY, O_NOFOLLOW } = fs.constants;
      const flags = O_APPEND | O_CREAT | O_WRONLY | (O_NOFOLLOW || 0);
      writeRecord(audit, flags, { action: 'resume', since: current.when });
      try { fs.unlinkSync(file()); } catch (error) { try { writeRecord(audit, flags, { action: 'resume_failed', since: current.when }); } catch { error.message += ' The stop is still in place, but its record says resume, because the record could not be written either.'; } throw error; }
      syncDirectory();
    } finally { unlock(lock); }
    console.log('spar resumed.');
    return;
  }
  if (args.length && (args.length !== 2 || args[0] !== '--reason' || !clean(args[1]))) {
    throw new Error('Use spar stop [--reason "reason"] or spar stop --clear.');
  }
  fs.mkdirSync(directory(), { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(directory()).isDirectory()) throw new Error('Cannot verify the stop directory.');
  try { writeRecord(file(), 'wx', { reason: clean(args[1] ?? 'manual stop') }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  syncDirectory();
  console.log(message(state()));
}

module.exports = { check, command, message, paths, state, watch };

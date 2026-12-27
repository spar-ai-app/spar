'use strict';

// Hub database errors seen by spar mcp and the remote bridge. Each failed tool call that hit an
// ERR_SQLITE error adds one JSON line to ~/.spar/logs/mcp-errors.log, so the cause can be found
// later. Only the tool name, the account label and error metadata are written, never tool
// arguments, task text or results. spar doctor shows the latest lines.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { redactor } = require('./redact');

const maxLogBytes = 1024 * 1024;
const shownPath = '~/.spar/logs/mcp-errors.log';
const logFile = () => process.env.SPAR_ERROR_LOG || path.join(os.homedir(), '.spar', 'logs', 'mcp-errors.log');

const sqliteError = error => typeof error?.code === 'string' && error.code.startsWith('ERR_SQLITE');
const primary = error => (Number.isInteger(error?.errcode) ? error.errcode & 255 : -1);
// SQLITE_BUSY and SQLITE_LOCKED: another connection or statement holds a lock. Worth waiting for.
const busyError = error => sqliteError(error) && [5, 6].includes(primary(error));
// SQLITE_NOMEM, READONLY, IOERR, CORRUPT, CANTOPEN, PROTOCOL and NOTADB, including extended codes.
const reopenError = error => sqliteError(error) && [7, 8, 10, 11, 14, 15, 26].includes(primary(error));

// SQLite result code names, by primary code, and the extended names spar is most likely to see.
const primaryNames = ['OK', 'ERROR', 'INTERNAL', 'PERM', 'ABORT', 'BUSY', 'LOCKED', 'NOMEM', 'READONLY', 'INTERRUPT',
  'IOERR', 'CORRUPT', 'NOTFOUND', 'FULL', 'CANTOPEN', 'PROTOCOL', 'EMPTY', 'SCHEMA', 'TOOBIG', 'CONSTRAINT', 'MISMATCH',
  'MISUSE', 'NOLFS', 'AUTH', 'FORMAT', 'RANGE', 'NOTADB', 'NOTICE', 'WARNING'];
const extendedNames = {
  5: ['RECOVERY', 'SNAPSHOT', 'TIMEOUT'],
  6: ['SHAREDCACHE', 'VTAB'],
  8: ['RECOVERY', 'CANTLOCK', 'ROLLBACK', 'DBMOVED', 'CANTINIT', 'DIRECTORY'],
  10: ['READ', 'SHORT_READ', 'WRITE', 'FSYNC', 'DIR_FSYNC', 'TRUNCATE', 'FSTAT', 'UNLOCK', 'RDLOCK', 'DELETE', 'BLOCKED',
    'NOMEM', 'ACCESS', 'CHECKRESERVEDLOCK', 'LOCK', 'CLOSE', 'DIR_CLOSE', 'SHMOPEN', 'SHMSIZE', 'SHMLOCK', 'SHMMAP', 'SEEK',
    'DELETE_NOENT', 'MMAP', 'GETTEMPPATH', 'CONVPATH', 'VNODE', 'AUTH', 'BEGIN_ATOMIC', 'COMMIT_ATOMIC', 'ROLLBACK_ATOMIC',
    'DATA', 'CORRUPTFS'],
  11: ['VTAB', 'SEQUENCE', 'INDEX'],
  14: ['NOTEMPDIR', 'ISDIR', 'FULLPATH', 'CONVPATH', 'DIRTYWAL', 'SYMLINK'],
  19: ['CHECK', 'COMMITHOOK', 'FOREIGNKEY', 'FUNCTION', 'NOTNULL', 'PRIMARYKEY', 'TRIGGER', 'UNIQUE', 'VTAB', 'ROWID', 'PINNED', 'DATATYPE'],
};

// A short name such as SQLITE_BUSY or SQLITE_IOERR_SHORT_READ.
function shortCode(error) {
  const code = error?.errcode;
  if (!Number.isInteger(code) || !primaryNames[code & 255]) return typeof error?.code === 'string' ? error.code : 'unknown';
  const name = 'SQLITE_' + primaryNames[code & 255];
  if (code < 256) return name;
  const extended = extendedNames[code & 255]?.[(code >> 8) - 1];
  return extended ? `${name}_${extended}` : `${name} (${code})`;
}

// Writes one line. Returns true when it was written. Any failure is ignored.
function logDatabaseError(error, { tool, label, outcome } = {}) {
  let file;
  try {
    file = logFile();
    const home = os.homedir();
    const redact = redactor();
    const clean = value => (typeof value === 'string' ? redact(home ? value.replaceAll(home, '~') : value) : value);
    const headerLines = typeof error?.message === 'string' ? error.message.split('\n').length : 1;
    const stack = typeof error?.stack === 'string'
      ? error.stack.split('\n').slice(headerLines).filter(line => /^    at /.test(line)).slice(0, 8).map(clean)
      : [];
    const name = typeof tool === 'string' && /^[a-z0-9_]{1,64}$/i.test(tool) ? clean(tool) : 'unknown';
    const entry = { time: new Date().toISOString(), pid: process.pid, tool: name, account: clean(label),
      code: clean(error?.code), errcode: error?.errcode, errstr: clean(error?.errstr), sqlite: shortCode(error),
      testRun: /^[a-f0-9-]{36}$/.test(process.env.SPAR_TEST_RUN_ID) ? process.env.SPAR_TEST_RUN_ID : undefined,
      ...(outcome && { outcome }), stack };
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // Appending and trimming share one lock, so a trim in another process cannot drop this line.
    const { lockSync, unlock } = require('../anthropic-budget');
    const lock = lockSync({ dir: path.dirname(file), lock: file + '.lock', windows: true }, 1000);
    try {
      const fd = fs.openSync(file, 'a+', 0o600);
      try {
        const stat = fs.fstatSync(fd);
        if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
        // A full disk can leave part of a line. Keep this entry on its own line.
        const last = Buffer.alloc(1);
        const torn = stat.size > 0 && fs.readSync(fd, last, 0, 1, stat.size - 1) === 1 && last[0] !== 10;
        // writeFileSync writes the whole line or throws.
        fs.writeFileSync(fd, (torn ? '\n' : '') + JSON.stringify(entry) + '\n');
      } finally { fs.closeSync(fd); }
      // A failed trim (another process has the log open on Windows, say) is retried at the next line.
      trimLog(file);
    } finally { unlock(lock); }
  } catch {
    return false;
  }
  return true;
}

// Past maxLogBytes, the oldest half is dropped. The rest is written to a private file and moved in place.
// Any failure is ignored and the staging file removed.
function trimLog(file) {
  const staging = `${file}.${process.pid}.tmp`;
  try {
    if (fs.statSync(file).size <= maxLogBytes) return;
    const text = fs.readFileSync(file, 'utf8');
    const cut = text.indexOf('\n', Math.floor(text.length / 2));
    const kept = cut === -1 ? '' : text.slice(cut + 1);
    fs.writeFileSync(staging, kept, { mode: 0o600 });
    fs.renameSync(staging, file);
  } catch {
    try { fs.rmSync(staging, { force: true }); } catch { /* nothing more to do */ }
  }
}

// The newest lines from the past days, oldest first. An unreadable log or line is skipped.
function recentErrors({ days = 7, count = 3, now = Date.now() } = {}) {
  let text;
  try { text = fs.readFileSync(logFile(), 'utf8'); } catch { return []; }
  const since = now - days * 24 * 60 * 60 * 1000;
  const entries = [];
  for (const line of text.split('\n')) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry && typeof entry.time === 'string' && Date.parse(entry.time) >= since) entries.push(entry);
  }
  return entries.slice(-count);
}

// One line per entry for spar doctor: time, tool and code, with control characters removed.
function describeRecent(entries) {
  const plain = value => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 120);
  return entries.map(entry => `${plain(entry.time).replace('T', ' ').slice(0, 16)} UTC  ${plain(entry.tool)}  ${plain(entry.sqlite ?? entry.code)}` +
    (entry.outcome ? `  (${plain(entry.outcome)})` : ''));
}

const faultText = (error, tool, notStarted = error?.sparRetrySafe === true) => {
  let text = busyError(error) ? 'The spar hub on the computer is busy. Try again in a moment.' : 'spar on the computer had an internal error. This is not a missing permission.';
  if (['spar_run', 'spar_start_run', 'spar_consult'].includes(tool) && !notStarted) {
    text += ' Before you try again, look with spar_list_runs whether the run started.';
  }
  return text;
};

module.exports = { sqliteError, busyError, reopenError, shortCode, logDatabaseError, recentErrors, describeRecent,
  logFile, shownPath, maxLogBytes, faultText };

'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { storage } = require('../../lib/remote/state.js');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
process.env.HOME = process.env.USERPROFILE = home;
delete process.env.SPAR_HUB_DIR;
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lq-')));
fs.chmodSync(dir, 0o700);
fs.writeFileSync(path.join(dir, 'spar.db'), '', { mode: 0o600 });
fs.writeFileSync(path.join(dir, 'spar.db-wal'), '', { mode: 0o600 });
process.env.SPAR_REMOTE_SYNTHETIC_DIR = dir;
const dbStat = fs.lstatSync(path.join(dir, 'spar.db'), { bigint: true });
const identity = { dev: String(dbStat.dev), ino: String(dbStat.ino) };
const realLstat = fs.lstatSync;
let plan = null, counts = {};
function install(p) {
  plan = p; counts = {};
  fs.lstatSync = (file, options) => {
    const stat = realLstat.call(fs, file, options);
    const base = path.basename(file);
    if (!plan[base]) return stat;
    const n = (counts[base] = (counts[base] || 0) + 1);
    try { stat.nlink = plan[base](n); } catch { stat.nlink = 1; }
    return stat;
  };
}
function restore() { fs.lstatSync = realLstat; plan = null; }
function run(p) { install(p); try { return storage().checkSynthetic(dir, identity); } finally { restore(); } }
function throws(p, base, wanted) {
  install(p);
  try { assert.throws(() => storage().checkSynthetic(dir, identity), /Remote storage needs private regular files\./); }
  finally { restore(); }
  assert.equal(counts[base], wanted);
}
// Ordinary valid input, all the way through.
install({ 'spar.db': () => 1, 'spar.db-wal': () => 1 });
assert.doesNotThrow(() => storage().checkSynthetic(dir, identity));
restore();
// Transient nlink 0 on -wal twice, then 1: wanted returns, now throws.
install({ 'spar.db': () => 1, 'spar.db-wal': n => n < 3 ? 0 : 1 });
assert.doesNotThrow(() => storage().checkSynthetic(dir, identity));
assert.equal(counts['spar.db-wal'], 3);
restore();
// Always 0 on -wal: throws after three looks.
throws({ 'spar.db': () => 1, 'spar.db-wal': () => 0 }, 'spar.db-wal', 3);
// Non-zero bad nlink on -wal: throws after one look.
throws({ 'spar.db': () => 1, 'spar.db-wal': () => 2 }, 'spar.db-wal', 1);
// spar.db itself is not retried.
throws({ 'spar.db': () => 0, 'spar.db-wal': () => 1 }, 'spar.db', 1);

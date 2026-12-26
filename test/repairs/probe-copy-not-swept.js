'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('../../lib/players').privateWindowsAcl = () => {};
const active = require('../../lib/active');
active.releaseOnExit = () => {};
active.forget = () => {};
const { shareCodexAuth, returnCodexAuth } = require('../../lib/codex-auth.js');
Object.defineProperty(process, 'platform', { value: 'win32' });
fs.symlinkSync = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
const home = path.join(root, 'home');
const tmp = path.join(root, 'tmp');
fs.mkdirSync(home);
fs.mkdirSync(tmp);
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.TMPDIR = tmp;
process.env.TEMP = tmp;
const srcDir = path.join(root, 'src');
fs.mkdirSync(srcDir);
const AUTH = Buffer.from('SIGNIN');
fs.writeFileSync(path.join(srcDir, 'auth.json'), AUTH);
const ago = new Date(Date.now() - 2 * 864e5);
function aged(file) { fs.utimesSync(file, ago, ago); }
function share(name) {
  const h = path.join(root, name);
  fs.mkdirSync(h);
  shareCodexAuth(h, srcDir);
  assert.deepEqual(fs.readFileSync(path.join(h, 'auth.json')), AUTH);
  returnCodexAuth(h);
  assert.deepEqual(fs.readFileSync(path.join(srcDir, 'auth.json')), AUTH);
}
function probe(turn, pid, extra) {
  const dir = path.join(home, '.spar', 'probes', 'codex-1', turn, 'codex');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.json'), AUTH);
  aged(path.join(dir, 'auth.json'));
  if (extra) {
    fs.writeFileSync(path.join(dir, 'auth.json.tmp'), 'tmp');
    aged(path.join(dir, 'auth.json.tmp'));
  }
  if (pid !== undefined) {
    fs.writeFileSync(path.join(dir, 'spar-owner.pid'), pid);
    aged(path.join(dir, 'spar-owner.pid'));
  }
  return dir;
}
let dir = probe('turn-a', '2147483647', true);
share('h1');
assert.equal(fs.existsSync(dir), false);
dir = probe('turn-b', String(process.pid), true);
share('h2');
assert.equal(fs.readFileSync(path.join(dir, 'auth.json'), 'utf8'), 'SIGNIN');
assert.equal(fs.readFileSync(path.join(dir, 'auth.json.tmp'), 'utf8'), 'tmp');
assert.equal(fs.readFileSync(path.join(dir, 'spar-owner.pid'), 'utf8'), String(process.pid));
dir = probe('turn-c', undefined, false);
share('h3');
assert.equal(fs.existsSync(path.join(dir, 'auth.json')), false);
dir = path.join(home, '.spar', 'probes', 'codex-1', 'turn-d', 'codex');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'auth.json'), AUTH);
share('h4');
assert.deepEqual(fs.readFileSync(path.join(dir, 'auth.json')), AUTH);

dir = probe('turn-e', '2147483647', true);
fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
fs.writeFileSync(path.join(dir, 'sessions', 'current.json'), '{}');
share('h5');
assert.equal(fs.existsSync(dir), true);

dir = probe('turn-f', '2147483647', true);
fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
const staleCurrent = path.join(dir, 'sessions', 'current.json');
fs.writeFileSync(staleCurrent, '{}');
aged(staleCurrent);
share('h6');
assert.equal(fs.existsSync(dir), false);

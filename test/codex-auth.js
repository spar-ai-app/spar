'use strict';
// Codex sign-in for isolated turns, where Windows refuses file links (no Developer Mode, no admin rights).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-codex-auth-'));
process.on('exit', () => fs.rmSync(temp, { recursive: true, force: true }));
const account = path.join(temp, 'account');
fs.mkdirSync(account);
const auth = path.join(account, 'auth.json');
const signIn = (id, n) => JSON.stringify({ tokens: { account_id: id, access_token: 'access-' + n, refresh_token: 'refresh-' + n } });
const ok = message => console.log('ok ' + message);

const platform = Object.getOwnPropertyDescriptor(process, 'platform');
const link = fs.symlinkSync;
const players = require('../lib/players');
const { codexConnectorHome } = require('../lib/connector-recipes');
const { returnCodexAuth } = require('../lib/codex-auth');
const privateWindowsAcl = players.privateWindowsAcl;
const closed = [];
let count = 0;

// Runs one turn's worth of sign-in handling as on Windows with file links refused.
function turn(during, { code = 'EPERM', on = 'win32' } = {}) {
  const home = path.join(temp, 'home-' + count++);
  fs.symlinkSync = () => { throw Object.assign(new Error(code + ': operation not permitted, symlink'), { code }); };
  if (platform.value !== 'win32') {
    // The real check runs icacls. Record what was closed, and that no sign-in was there yet.
    players.privateWindowsAcl = (dir, created) => closed.push({ dir, created, early: !fs.existsSync(path.join(dir, 'auth.json')) });
  }
  Object.defineProperty(process, 'platform', { ...platform, value: on });
  try {
    const env = codexConnectorHome(home, account);
    assert.equal(env.CODEX_HOME, home);
    const copy = path.join(home, 'auth.json');
    during?.(copy);
    returnCodexAuth(home);
    return copy;
  } finally {
    Object.defineProperty(process, 'platform', platform);
    fs.symlinkSync = link;
    players.privateWindowsAcl = privateWindowsAcl;
  }
}

fs.writeFileSync(auth, signIn('owner', 1), { mode: 0o600 });
let copy = turn(file => {
  assert.equal(fs.readFileSync(file, 'utf8'), signIn('owner', 1));
  assert.ok(fs.lstatSync(file).isFile());
  assert.equal(fs.statSync(file).nlink, 1, 'Codex 0.180 refuses to save through a hard link');
  if (platform.value !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});
assert.ok(!fs.existsSync(copy), 'the copy is deleted');
assert.equal(fs.readFileSync(auth, 'utf8'), signIn('owner', 1));
if (platform.value !== 'win32') assert.deepEqual(closed, [{ dir: path.dirname(copy), created: true, early: true }]);
ok('a refused file link becomes a private copy, closed before the sign-in goes in and deleted afterwards');

turn(file => fs.writeFileSync(file, signIn('owner', 2)));
assert.equal(fs.readFileSync(auth, 'utf8'), signIn('owner', 2));
// Codex 0.180 replaces the file instead of writing into it.
turn(file => { fs.writeFileSync(file + '.new', signIn('owner', 3)); fs.renameSync(file + '.new', file); });
assert.equal(fs.readFileSync(auth, 'utf8'), signIn('owner', 3));
assert.deepEqual(fs.readdirSync(account), ['auth.json'], 'no stage file is left');
ok('a sign-in Codex refreshed during the turn is saved, however Codex writes it');

for (const [why, text] of [['another account', signIn('someone', 4)], ['damaged', '{"tokens":'],
  ['tokens of the wrong type', JSON.stringify({ tokens: { account_id: 'owner', access_token: true, refresh_token: {} } })], ['empty', ''], ['signed out', '{}']]) {
  assert.ok(!fs.existsSync(turn(file => fs.writeFileSync(file, text))));
  assert.equal(fs.readFileSync(auth, 'utf8'), signIn('owner', 3), why);
}
turn(file => fs.rmSync(file));
assert.equal(fs.readFileSync(auth, 'utf8'), signIn('owner', 3), 'a deleted copy changes nothing');
turn(file => { fs.writeFileSync(file, signIn('owner', 5)); fs.writeFileSync(auth, signIn('owner', 6)); });
assert.equal(fs.readFileSync(auth, 'utf8'), signIn('owner', 6), 'a newer sign-in made meanwhile wins');
turn(file => { fs.writeFileSync(file, signIn('owner', 7)); fs.rmSync(auth); });
assert.ok(!fs.existsSync(auth), 'signing out meanwhile stays signed out');
assert.ok(!fs.existsSync(turn(file => assert.ok(!fs.existsSync(file)))), 'no sign-in file, no copy');
ok('a different account, damaged file, newer sign-in or sign-out is never overwritten');

fs.writeFileSync(auth, signIn('owner', 8), { mode: 0o600 });
assert.throws(() => turn(null, { code: 'EEXIST' }), /EEXIST/);
if (platform.value !== 'win32') {
  assert.throws(() => turn(null, { on: 'linux' }), /EPERM/, 'other systems keep the link and never copy');
  const home = path.join(temp, 'linked');
  codexConnectorHome(home, account);
  assert.equal(fs.readlinkSync(path.join(home, 'auth.json')), auth);
  returnCodexAuth(home);
  assert.equal(fs.readFileSync(auth, 'utf8'), signIn('owner', 8));
}
ok('Mac and Linux still link the sign-in, and other link errors stop the turn');

const old = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-connector-'));
const recent = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-connector-'));
const busy = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-connector-'));
try {
  for (const dir of [old, recent, busy]) {
    fs.mkdirSync(path.join(dir, 'codex'));
    fs.writeFileSync(path.join(dir, 'codex', 'auth.json'), 'synthetic fixture');
  }
  const before = new Date(Date.now() - 25 * 60 * 60 * 1000);
  fs.utimesSync(path.join(old, 'codex', 'auth.json'), before, before);
  fs.utimesSync(path.join(busy, 'codex', 'auth.json'), before, before);
  const owner = path.join(busy, 'codex', 'spar-owner.pid');
  for (const pid of [String(process.pid), 'damaged', '']) {
    fs.writeFileSync(owner, pid);
    turn();
    assert.ok(fs.existsSync(path.join(busy, 'codex', 'auth.json')), 'a turn that still runs, or may, keeps its copy');
  }
  const ended = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(owner, String(ended));
  turn();
  assert.ok(!fs.existsSync(path.join(busy, 'codex', 'auth.json')), 'the copy of a spar that ended is removed');
  assert.ok(!fs.existsSync(path.join(old, 'codex', 'auth.json')));
  assert.ok(fs.existsSync(path.join(recent, 'codex', 'auth.json')));
} finally { for (const dir of [old, recent, busy]) fs.rmSync(dir, { recursive: true, force: true }); }
ok('a copy left by a killed spar is removed after a day, and a running turn keeps its own');

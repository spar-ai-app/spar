'use strict';
// Codex sign-in for isolated turns, where Windows refuses file links (no Developer Mode, no admin rights).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { signalWhenReady } = require('./fakes/signal-runner');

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
  // Looks like a refresh of the saved sign-in. A leftover is deleted all the same, never saved back.
  for (const dir of [old, busy]) fs.writeFileSync(path.join(dir, 'codex', 'auth.json'), signIn('owner', 99));
  fs.writeFileSync(auth, signIn('owner', 8));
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
  assert.equal(fs.readFileSync(auth, 'utf8'), signIn('owner', 8), 'a sweep never writes a copy back');
} finally { for (const dir of [old, recent, busy]) fs.rmSync(dir, { recursive: true, force: true }); }
ok('a copy left by a killed spar is removed after a day, and a running turn keeps its own');

const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'];
const refusals = fs.rmSync;
let tries = 0;
const gone = turn(file => {
  fs.rmSync = (target, options) => {
    if (target === file && !tries++) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return refusals(target, options);
  };
});
fs.rmSync = refusals;
assert.equal(tries, 2);
assert.ok(!fs.existsSync(gone));
ok('a deletion that Windows refuses for a moment is tried again');

// The way out removes the whole home, so it must only ever be a folder spar made for the turn.
fs.writeFileSync(auth, signIn('owner', 1));
assert.throws(() => codexConnectorHome(account, account), /EEXIST/);
assert.equal(fs.readFileSync(auth, 'utf8'), signIn('owner', 1));
ok('a Codex home is always a new folder, never one that is already there');

// A made-up Codex that keeps writing a refreshed sign-in into the copy. It says that it started before
// it touches the copy, and says when the first refresh is in place.
const fake = path.join(temp, 'fake-codex.js');
fs.writeFileSync(fake, `'use strict';
const fs = require('node:fs');
const [copy, pidFile, text] = process.argv.slice(2);
process.on('uncaughtException', error => { fs.writeFileSync(pidFile + '.error', String(error.stack)); process.exit(1); });
fs.writeFileSync(pidFile, String(process.pid));
let ready = false;
function write() {
  try {
    fs.writeFileSync(copy + '.new', text);
    fs.renameSync(copy + '.new', copy);
  } catch (error) {
    // Windows refuses for a moment while something else has the file open. Try again on the next tick.
    if (['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) return;
    throw error;
  }
  // This is outside the try above (its catch does not retry this), so it needs its own. Returning leaves ready false.
  if (!ready) try { fs.writeFileSync(pidFile + '.ready.new', 'ready'); fs.renameSync(pidFile + '.ready.new', pidFile + '.ready'); }
  catch (error) { if (['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) return; throw error; }
  ready = true;
}
write();
setInterval(write, 1);
`);

// A spar with one copy and that Codex.
const spar = path.join(temp, 'spar.js');
fs.writeFileSync(spar, `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const [lib, account, home, pidFile, signal, how, owner, refreshed, fake] = process.argv.slice(2);
const { codexConnectorHome } = require(path.join(lib, 'connector-recipes'));
const { returnCodexAuth } = require(path.join(lib, 'codex-auth'));
const { runCli } = require(path.join(lib, 'run'));
if (process.platform !== 'win32') require(path.join(lib, 'players')).privateWindowsAcl = () => {};
fs.symlinkSync = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
Object.defineProperty(process, 'platform', { value: 'win32' });
const copy = path.join(home, 'auth.json');
// Codex counts as stopped once a call of killRunning has returned. Its process ID would not show that:
// a killed child that is not reaped yet still looks alive on Mac and Linux.
const run = require(path.join(lib, 'run'));
const { killRunning } = run;
let stopped = false;
run.killRunning = () => { killRunning(); stopped = true; };
// Whether Codex was stopped at the first save and at the first deletion, and how often each was done. A
// give-back ends with the deletion of the copy, so a completed deletion of the copy counts one.
let savedAfter, deletedAfter, saves = 0, returns = 0;
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  const saving = to === fs.realpathSync(path.join(account, 'auth.json'));
  if (saving) savedAfter ??= stopped;
  rename(from, to);
  if (saving) saves++;
};
// Record every deletion of the copy: Codex writes it again, so finding the file proves nothing.
let removals = 0, refused = false;
const remove = fs.rmSync;
fs.rmSync = (file, options) => {
  if (file === copy || file === home) { removals++; deletedAfter ??= stopped; }
  // On the way out, Windows refuses the first deletion of the folder for a moment.
  if (file === home && !refused) { refused = true; throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); }
  remove(file, options);
  if (file === copy) returns++;
};
// Another part of spar that handles the signal and gives the copy back once its turn has stopped.
if (owner === 'owner') process.on(signal, () => {
  const early = removals;
  setImmediate(() => {
  const untouched = early === 0 && removals === 0;
  process.kill(Number(fs.readFileSync(pidFile)), 0);
  run.killRunning();
  // Looked at once Codex has stopped: Windows can hide a file for a moment while it is being replaced.
  const kept = untouched && fs.existsSync(copy);
  returnCodexAuth(home);
  setImmediate(() => setImmediate(() => {
    fs.writeSync(1, 'kept=' + kept + ' handlers=' + process.listenerCount(signal) + '\\n');
    process.exit(7);
  }));
  });
});
codexConnectorHome(home, account);
// Added after the sign-in code's own exit listener, so it runs once that has given back what was left.
process.on('exit', () => fs.writeSync(1, 'stopped-before-save=' + savedAfter + ' stopped-before-delete=' + deletedAfter +
  ' saves=' + saves + ' returns=' + returns + '\\n'));
// What a Codex stopped while saving can leave behind.
fs.writeFileSync(path.join(home, 'auth.json.partial'), refreshed);
// The launch is given: by name, Windows would look for this program on PATH with an extension added.
// Once the refresh is written, spar ends it itself. Written at once, so that the exit cannot lose it.
const over = why => {
  if (fs.existsSync(pidFile + '.ready')) return;
  fs.writeSync(1, why + '\\n');
  process.exit(1);
};
runCli('codex', [fake, copy, pidFile, refreshed], { launch: { command: process.execPath, prefix: [] } }).then(
  result => over('the made-up Codex ended: ' + result.code + ' ' + result.stderr),
  error => over('the made-up Codex did not start: ' + error.message));
const poll = setInterval(() => {
  if (!fs.existsSync(pidFile + '.ready')) return;
  clearInterval(poll);
  setInterval(() => {}, 1000);
  console.log('ready');
  if (how === 'emit') process.emit(signal);
}, 5);
`);

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
function ended(signal, owner) {
  const home = path.join(temp, 'signal-' + count++);
  const pidFile = home + '.pid';
  fs.writeFileSync(auth, signIn('owner', 1));
  // Windows has no kill() that delivers a signal, and no system delivers SIGBREAK through it.
  const how = platform.value === 'win32' || signal === 'SIGBREAK' ? 'emit' : 'kill';
  const command = [process.execPath, spar, path.join(__dirname, '..', 'lib'), account, home, pidFile,
    signal, how, owner, signIn('owner', 2), fake];
  let result;
  if (how === 'kill') result = signalWhenReady(command, { env: process.env, readyPattern: 'ready', signal });
  else {
    const run = spawnSync(command[0], command.slice(1), { encoding: 'utf8', timeout: 30000 });
    result = { code: run.status, output: run.stdout + run.stderr };
  }
  // What every failure shows.
  const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const pid = Number(read(pidFile));
  const seen = [signal + ' ' + owner + ': exit ' + result.code, 'Codex ' + (pid ? 'started as ' + pid : 'never started') +
    (read(pidFile + '.ready') ? ', refresh written' : ', no refresh written'), 'Codex error: ' + (read(pidFile + '.error') || 'none'),
    'output: ' + result.output].join('\n');
  assert.ok(pid && read(pidFile + '.ready'), seen);
  const until = Date.now() + 5000;
  while (alive(pid) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  assert.ok(!alive(pid), 'Codex is stopped\n' + seen);
  assert.ok(!fs.existsSync(path.join(home, 'auth.json')), 'no copy is left\n' + seen);
  if (owner === 'alone') assert.ok(!fs.existsSync(home), 'nothing of the private home is left\n' + seen);
  assert.equal(fs.readFileSync(auth, 'utf8'), signIn('owner', 2), 'the refresh is saved\n' + seen);
  assert.match(result.output, /stopped-before-save=true stopped-before-delete=true /, 'Codex is stopped first\n' + seen);
  assert.match(result.output, / saves=1 returns=1\b/, 'the copy is given back once\n' + seen);
  assert.equal(read(pidFile + '.error'), '', 'Codex was stopped, it did not fail\n' + seen);
  return { ...result, seen };
}

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129], ['SIGBREAK', 130]]) {
  const result = ended(signal, 'alone');
  assert.equal(result.code, code, result.seen);
}
ok('Ctrl-C and the other stop signals stop Codex, save the refresh, delete the copy and end spar');

for (const signal of signals) {
  const result = ended(signal, 'owner');
  assert.equal(result.code, 7, result.seen);
  assert.match(result.output, /kept=true handlers=1/, result.seen);
}
ok('where another part of spar handles the signal, the copy stays until that turn gives it back');

// A real signal that lands while a finally block is giving the copy back. Windows cannot send one.
if (platform.value !== 'win32') {
  const during = path.join(temp, 'during.js');
  fs.writeFileSync(during, `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const [lib, account, home, signal, order] = process.argv.slice(2);
// Loaded before the sign-in code, as a match does.
require(path.join(lib, 'active'));
const { codexConnectorHome } = require(path.join(lib, 'connector-recipes'));
const { returnCodexAuth } = require(path.join(lib, 'codex-auth'));
require(path.join(lib, 'players')).privateWindowsAcl = () => {};
fs.symlinkSync = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
Object.defineProperty(process, 'platform', { value: 'win32' });
let copy;
function made(dir) {
  codexConnectorHome(dir, account);
  copy = path.join(dir, 'auth.json');
  removals = 0;
}
const refresh = () => fs.writeFileSync(copy, fs.readFileSync(copy, 'utf8').replace(/-1"/g, '-2"'));
let saves = 0, removals = 0;
const rename = fs.renameSync, remove = fs.rmSync;
fs.renameSync = (from, to) => {
  if (to === fs.realpathSync(path.join(account, 'auth.json'))) { saves++; process.kill(process.pid, signal); }
  return rename(from, to);
};
fs.rmSync = (file, options) => { if (file === copy) removals++; return remove(file, options); };
process.on('exit', () => console.log('saves=' + saves + ' removals=' + removals));
if (order === 'alone') {
  made(home);
  refresh();
  try {} finally { returnCodexAuth(home); }
} else {
  // A second copy comes and goes while the first one's listeners are about to be removed. Queued before
  // that return, so it runs just ahead of the removal, in the same turn of the event loop.
  made(home + '-a');
  setImmediate(() => setImmediate(() => {
    made(home);
    refresh();
    returnCodexAuth(home);
  }));
  returnCodexAuth(home + '-a');
}
`);
  for (const [signal, code, order] of [['SIGINT', 130, 'alone'], ['SIGTERM', 143, 'alone'], ['SIGHUP', 129, 'alone'],
    ['SIGINT', 130, 'second'], ['SIGTERM', 143, 'second'], ['SIGHUP', 129, 'second']]) {
    const home = path.join(temp, 'during-' + count++);
    fs.writeFileSync(auth, signIn('owner', 1));
    const run = spawnSync(process.execPath, [during, path.join(__dirname, '..', 'lib'), account, home, signal, order], { encoding: 'utf8', timeout: 30000 });
    assert.match(run.stdout, /saves=1 removals=1/, run.stdout + run.stderr);
    assert.equal(run.status, code, signal + ' still ends spar (' + order + '): ' + run.status + ' ' + run.signal + run.stderr);
    assert.ok(!fs.existsSync(path.join(home, 'auth.json')));
    assert.equal(fs.readFileSync(auth, 'utf8'), signIn('owner', 2));
  }
  ok('a signal during the give-back leaves it done exactly once, and still ends spar');
}

// The listeners go one turn of the event loop after the last copy.
const later = () => new Promise(resolve => setImmediate(() => setImmediate(resolve)));
(async () => {
  await later();
  const listeners = () => signals.map(signal => process.listenerCount(signal));
  const none = listeners();
  const held = signals.map((signal, i) => none[i] + 1);
  turn(() => {
    assert.deepEqual(listeners(), held);
    turn(() => assert.deepEqual(listeners(), held, 'two copies share the handlers'));
    assert.deepEqual(listeners(), held, 'kept while a copy is left');
  });
  turn(() => {});
  await later();
  assert.deepEqual(listeners(), none, 'removed with the last copy');
  if (platform.value !== 'win32') {
    const home = path.join(temp, 'linked-quiet');
    codexConnectorHome(home, account);
    assert.deepEqual(listeners(), none, 'a linked sign-in adds no handler');
    returnCodexAuth(home);
  }
  ok('signal handlers are there only while a copy exists');
})().catch(error => { console.error(error); process.exitCode = 1; });

'use strict';
// CT-6c-1, the owner's side: spar hands each confined player run to a free pool user through the
// root-owned launcher, and reads the reply back without following anything the player planted.
// The launcher, folders and users come from scripts/ct6c-setup.sh. Nothing here runs as root.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const POOL = {
  claude: ['_sparclaude1', '_sparclaude2', '_sparclaude3', '_sparclaude4'],
  codex: ['_sparcodex1', '_sparcodex2', '_sparcodex3', '_sparcodex4'],
};
// Replies larger than this are cut off with a notice, so a player cannot exhaust spar's memory.
const REPLY_CAP = 256 * 1024 * 1024;

// Where everything lives. Tests pass their own site; production uses the fixed install.
const SITE = Object.freeze({
  root: '/Library/Application Support/spar',
  launcher: '/Library/PrivilegedHelperTools/spar-player-launch',
  locks: () => path.join(os.homedir(), '.spar', 'ct6c-locks'),
  // How to start the launcher as a pool user: sudo with no prompt, never a shell.
  command: user => ({ command: '/usr/bin/sudo', prefix: ['-n', '-u', user] }),
  env: () => ({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }),
});

class NotReady extends Error {
  constructor(message) { super(message); this.name = 'NotReady'; }
}

// The launcher must be the root-owned, read-only file setup installed.
function installed(site = SITE) {
  let s;
  try { s = fs.lstatSync(site.launcher); } catch { throw new NotReady('player users are not set up; run spar players confine-setup'); }
  const rootOwned = site === SITE ? s.uid === 0 : true;
  if (!s.isFile() || !rootOwned || (s.mode & 0o022) || (s.mode & 0o6000)) {
    throw new NotReady('the player launcher is not root-owned and read-only; run spar players confine-setup');
  }
}

function lockDir(site) {
  const dir = site.locks();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const s = fs.lstatSync(dir);
  if (!s.isDirectory() || s.uid !== process.getuid() || (s.mode & 0o077)) throw new Error('Unsafe lock folder');
  return dir;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

// One run per pool user at a time. The lock is a folder (mkdir is atomic) holding "<pid> <token>".
// A lock whose holder is gone is taken over, but only by whoever holds the user's takeover folder, so two
// spar processes can never both take over the same stale lock. Release removes the lock only if it is
// still this holder's. A user whose stop ever failed is retired.
const STALE_MS = 30000;
function holderOf(lock) {
  let text = '';
  try { text = fs.readFileSync(path.join(lock, 'owner'), 'utf8'); } catch { /* not there yet */ }
  const m = /^([1-9][0-9]*) ([0-9a-z-]+)$/.exec(text);
  if (m) return { pid: Number(m[1]), token: m[2] };
  // No complete owner file: it is being put in place, unless the folder is old (its maker died in between).
  try { return Date.now() - fs.statSync(lock).mtimeMs > STALE_MS ? { pid: 0, token: '' } : null; } catch { return null; }
}

function claim(lock) {
  const token = crypto.randomBytes(16).toString('hex');
  fs.mkdirSync(lock, { mode: 0o700 });
  // Written whole under another name, then renamed in, so a reader never sees a partial owner file.
  const tmp = path.join(lock, 'owner.' + token + '.new');
  try {
    fs.writeFileSync(tmp, process.pid + ' ' + token, { flag: 'wx', mode: 0o600 });
    fs.linkSync(tmp, path.join(lock, 'owner'));
  } catch (error) {
    if (error.code === 'ENOENT') error.code = 'EEXIST';
    throw error;
  } finally { try { fs.unlinkSync(tmp); } catch { /* gone */ } }
  return () => {
    const now = holderOf(lock);
    if (now && now.pid === process.pid && now.token === token) fs.rmSync(lock, { recursive: true, force: true });
  };
}

function tryLock(site, user) {
  const dir = lockDir(site);
  if (fs.existsSync(path.join(dir, user + '.retired'))) return null;
  const lock = path.join(dir, user + '.lock');
  try { return claim(lock); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const seen = holderOf(lock);
  if (!seen || (seen.pid && alive(seen.pid))) return null;
  // The holder is gone. Take over only while holding the takeover folder, and only if the lock is still
  // the one seen as stale (nobody else replaced it in between).
  const takeover = path.join(dir, user + '.takeover');
  const token = crypto.randomBytes(16).toString('hex');
  try { fs.mkdirSync(takeover, { mode: 0o700 }); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // A takeover folder left by a spar that died during a takeover (they take milliseconds).
    const held = holderOf(takeover); if (held && !(held.pid && alive(held.pid))) { try { fs.rmSync(takeover, { recursive: true, force: true }); } catch { /* gone */ } }
    return null;
  }
  try { fs.writeFileSync(path.join(takeover, 'owner'), process.pid + ' ' + token, { flag: 'wx', mode: 0o600 }); } catch { return null; }
  try {
    const now = holderOf(lock);
    if (!now || now.pid !== seen.pid || now.token !== seen.token) return null;
    fs.rmSync(lock, { recursive: true, force: true });
    let release;
    try { release = claim(lock); } catch (error) { if (error.code === 'EEXIST') return null; throw error; }
    const held = holderOf(takeover);
    if (!held || held.pid !== process.pid || held.token !== token) { release(); return null; }
    return release;
  } finally { try { if (holderOf(takeover)?.token === token) fs.rmSync(takeover, { recursive: true, force: true }); } catch { /* gone */ } }
}

async function acquire(provider, signal, site = SITE) {
  const users = POOL[provider];
  if (!users) throw new Error('No player users for ' + provider);
  for (;;) {
    signal?.throwIfAborted();
    for (const user of users) {
      const release = tryLock(site, user);
      if (release) return { user, release };
    }
    if (users.every(user => fs.existsSync(path.join(lockDir(site), user + '.retired')))) {
      throw new NotReady('every ' + provider + ' player user is retired; run spar players confine-setup again');
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

function launcherSync(site, user, args, input) {
  const { command, prefix } = site.command(user);
  return spawnSync(command, [...prefix, site.launcher, ...args], {
    cwd: '/', env: site.env(user), input, encoding: 'utf8', timeout: 15000, stdio: ['pipe', 'pipe', 'pipe'],
  });
}

// Kills every process of the pool user. A failed stop retires the user so it is never used again.
function stop(site, user) {
  const r = launcherSync(site, user, ['stop'], '');
  if (r.status === 0) return true;
  fs.writeFileSync(path.join(lockDir(site), user + '.retired'), new Date().toISOString() + '\n', { mode: 0o600 });
  return false;
}

const selftested = new Set();
function selftest(site, user) {
  if (selftested.has(site.launcher + user)) return;
  const r = launcherSync(site, user, ['selftest'], '');
  if (r.status !== 0) {
    fs.writeFileSync(path.join(lockDir(site), user + '.retired'), new Date().toISOString() + '\n', { mode: 0o600 });
    throw new NotReady('the player user ' + user + ' failed its stop check');
  }
  selftested.add(site.launcher + user);
}

function runPaths(site, user, id) {
  const base = path.join(site.root, 'runs', user);
  return { in: path.join(base, 'in', id), out: path.join(base, 'out', id), outRoot: path.join(base, 'out') };
}

// The run's input folder: a new random name, created exclusively, readable by the pool user's group.
function prepare(site, user) {
  const id = crypto.randomBytes(16).toString('hex');
  const p = runPaths(site, user, id);
  fs.mkdirSync(p.in, { mode: 0o750 });
  fs.chmodSync(p.in, 0o750);
  return { id, ...p };
}

function writeInput(dir, name, data) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, data, { flag: 'wx', mode: 0o640 });
  fs.chmodSync(file, 0o640);
  return file;
}

// Reads a file the player wrote: no links, no FIFOs, a plain file owned by the pool user, size capped.
function readOwned(file, uid, cap = REPLY_CAP) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch { return null; }
  try {
    const s = fs.fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== uid) return null;
    const size = Math.min(s.size, cap);
    const buf = Buffer.alloc(size);
    let got = 0;
    while (got < size) {
      const n = fs.readSync(fd, buf, got, size - got, got);
      if (n <= 0) break;
      got += n;
    }
    const text = buf.subarray(0, got).toString('utf8');
    return s.size > cap ? text + '\n[spar: the reply was longer than the limit and was cut off here.]' : text;
  } finally { fs.closeSync(fd); }
}

// Everything in an app bundle, in a fixed order. A link must be relative and stay inside the bundle.
function bundleEntries(root, at = '') {
  const inside = p => p === root || p.startsWith(root + path.sep);
  return fs.readdirSync(path.join(root, at)).sort().flatMap(name => {
    const rel = path.join(at, name);
    const full = path.join(root, rel);
    const s = fs.lstatSync(full);
    if (s.isDirectory()) return [{ rel, type: 'dir' }, ...bundleEntries(root, rel)];
    if (s.isFile()) return [{ rel, type: 'file', size: s.size }];
    if (s.isSymbolicLink()) {
      const link = fs.readlinkSync(full);
      if (!path.isAbsolute(link) && inside(path.resolve(path.dirname(full), link)) && inside(fs.realpathSync(full))) {
        return [{ rel, type: 'link', link }];
      }
    }
    throw new Error('Unexpected entry in the app bundle');
  });
}

function copyBundle(from, to) {
  fs.mkdirSync(to);
  fs.chmodSync(to, 0o755);
  for (const { rel, type, link } of bundleEntries(from)) {
    const out = path.join(to, rel);
    if (type === 'link') { fs.symlinkSync(link, out); continue; }
    if (type === 'dir') fs.mkdirSync(out);
    else fs.copyFileSync(path.join(from, rel), out, fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(out, 0o755);
  }
}

// Copies the pinned CLI files into cli/<provider>/<digest>/ once. Each use marks the pin as fresh. Pins
// unused for a day and copies abandoned for an hour are removed: runs end within their time limit, so
// nothing in use is ever removed, and two spar processes copying the same pin at once both succeed.
const PIN_AGE_MS = 24 * 60 * 60 * 1000;
const COPY_AGE_MS = 60 * 60 * 1000;
function pinToPool(site, provider, pin) {
  const base = path.join(site.root, 'cli', provider);
  const dir = path.join(base, pin.digest);
  const names = pin.files.map(f => path.basename(f));
  if (new Set(names).size !== names.length) throw new Error('Pinned files must have different names');
  if (!fs.existsSync(dir)) {
    const tmp = fs.mkdtempSync(path.join(base, '.new-'));
    if (pin.bundle) copyBundle(pin.bundle, path.join(tmp, path.basename(pin.bundle)));
    else {
      for (const f of pin.files) {
        const to = path.join(tmp, path.basename(f));
        fs.copyFileSync(f, to);
        fs.chmodSync(to, 0o755);
      }
    }
    fs.chmodSync(tmp, 0o755);
    try { fs.renameSync(tmp, dir); } catch (error) {
      // Another spar put the same pin in place first.
      fs.rmSync(tmp, { recursive: true, force: true });
      if (!fs.existsSync(dir)) throw error;
    }
  }
  const now = new Date();
  fs.utimesSync(dir, now, now);
  for (const old of fs.readdirSync(base)) {
    if (old === pin.digest) continue;
    const at = path.join(base, old);
    let s;
    try { s = fs.lstatSync(at); } catch { continue; }
    const age = Date.now() - s.mtimeMs;
    if (age > (old.startsWith('.new-') ? COPY_AGE_MS : PIN_AGE_MS)) fs.rmSync(at, { recursive: true, force: true });
  }
  const rel = name => pin.digest + '/' + name;
  if (pin.bundle) return { cli: rel(path.relative(path.dirname(pin.bundle), pin.files[0])) };
  return names.length === 1 ? { cli: rel(names[0]) } : { cli: rel(names[0]), script: rel(names[1]) };
}

// Safe summary of an unsuccessful resolved launch result, without raw stderr or error text.
function resultFailure(result) {
  if (!result || typeof result !== 'object') return '';
  const parts = [];
  if (result.error) parts.push('error');
  if (result.signal) {
    parts.push(typeof result.signal === 'string' && /^SIG[A-Z0-9]{1,16}$/.test(result.signal)
      ? 'signal ' + result.signal
      : 'signal');
  }
  if (result.code !== undefined && result.code !== 0 && (result.code !== null || parts.length === 0)) {
    if (typeof result.code === 'number' && Number.isInteger(result.code)) parts.push('exit code ' + result.code);
    else if (result.code === null) parts.push('exit code null');
    else parts.push('non-zero exit code');
  }
  return parts.join(', ');
}

// One confined run, start to finish. `outputs` names files to read back from the output folder.
// `stage(paths)` returns the CLI arguments with any files the player
// needs written into paths.in and any file it writes pointed into paths.out. `launch` is runCli.
// Dual-failure contract when stop fails and retires the pool user (`note`):
// - If `try` (including `launch`) throws, that error keeps propagating with `; <note>` appended to
//   `message` and `.retired = note` (when it is an extensible object with a string `message`).
// - If `launch` resolves with an unsuccessful result (non-zero `code`, `signal`, or `error`), throws
//   `NotReady` with a safe status summary plus `; <note>` (never raw `stderr` or `error` text),
//   `.retired = note`, and non-enumerable `.result = done.result`.
// - If `launch` resolves with a successful result and the run was not cancelled before `stop`,
//   throws plain `NotReady(note)`.
// - If `options.signal` was already aborted when `stop` is called, a cancel that arrives during or
//   after `stop` does not count. A resolved result, successful or not, does not override the
//   cancellation, and `options.signal.reason` itself is thrown. The decision is by `aborted` alone,
//   whatever the reason's code,
//   name or type. The reason gets `; <note>` appended to its `message` and `.retired = note` only when
//   it is a non-null extensible object with no own `retired` and a string `message` whose own
//   descriptor, if any, is a string-valued data property that is writable or configurable; otherwise
//   the reason is thrown unchanged.
async function run({ provider, account, pin, port, web, input, stage, launch, options, outputs = [], site = SITE }) {
  if (account !== undefined && !/^[a-z0-9-]{1,64}$/.test(account)) throw new Error('Unexpected account name');
  installed(site);
  const { user, release } = await acquire(provider, options.signal, site);
  const note = 'the player user ' + user + ' could not be stopped, so it was retired';
  let paths, uid;
  let done, stopped = true, cancelled = false;
  let failed;
  try {
    selftest(site, user);
    uid = fs.lstatSync(runPaths(site, user, 'x').outRoot).uid;
    const where = pinToPool(site, provider, pin);
    paths = prepare(site, user);
    const args = stage(paths);
    writeInput(paths.in, 'prompt', input ?? '');
    writeInput(paths.in, 'run.json', JSON.stringify({ provider, ...(account ? { account } : {}), ...where, port, web: Boolean(web), args }));
    const { command, prefix } = site.command(user);
    const result = await launch(provider, ['run', paths.id], {
      ...options, input: '', lifeline: true, cwd: '/', env: site.env(user),
      launch: { command, prefix: [...prefix, site.launcher] },
    });
    // Read what the player wrote before its output folder is cleaned.
    const files = Object.fromEntries(outputs.map(name => [name, readOwned(path.join(paths.out, name), uid)]));
    done = { result, paths, files };
  } catch (error) {
    failed = error;
    throw error;
  } finally {
    cancelled = options.signal?.aborted === true;
    stopped = stop(site, user);
    if (!stopped && failed && typeof failed === 'object' && typeof failed.message === 'string' && Object.isExtensible(failed)) {
      try { Object.defineProperty(failed, 'message', { value: failed.message + '; ' + note, configurable: true, writable: true }); } catch { /* fixed message; retired still records it */ }
      try { failed.retired = note; } catch { /* frozen */ }
    }
    if (paths) {
      fs.rmSync(paths.in, { recursive: true, force: true });
      if (stopped) launcherSync(site, user, ['clean'], '');
    }
    release();
  }
  if (!stopped) {
    const failure = resultFailure(done && done.result);
    if (cancelled) {
      const reason = options.signal.reason;
      try {
        if (reason !== null && typeof reason === 'object' && Object.isExtensible(reason)
          && !Object.prototype.hasOwnProperty.call(reason, 'retired')) {
          const descriptor = Object.getOwnPropertyDescriptor(reason, 'message');
          let text;
          if (descriptor) {
            if ('value' in descriptor) text = descriptor.value;
          } else {
            text = reason.message;
          }
          if (typeof text === 'string' && (!descriptor || descriptor.writable || descriptor.configurable)) {
            if (descriptor) Object.defineProperty(reason, 'message', { value: text + '; ' + note });
            else Object.defineProperty(reason, 'message', { value: text + '; ' + note, writable: true, configurable: true });
            Object.defineProperty(reason, 'retired', { value: note, writable: true, configurable: true });
          }
        }
      } catch { /* a reason that resists the note is thrown unchanged */ }
      throw reason;
    }
    if (!failure) throw new NotReady(note);
    const error = new NotReady('the player run failed (' + failure + '); ' + note);
    error.retired = note;
    Object.defineProperty(error, 'result', { value: done.result, enumerable: false, configurable: true, writable: true });
    throw error;
  }
  return done;
}

// Stores a confined player's own sign-in. The secret goes to the launcher on stdin, never on a command line.
// account: a named spar account such as work in claude@work, or undefined for the main sign-in.
function signin(provider, secret, site = SITE, account) {
  if (!POOL[provider]) throw new Error('Sign in claude or codex.');
  if (account !== undefined && !/^[a-z0-9-]{1,64}$/.test(account)) throw new Error('Account names use lowercase letters, digits and dashes.');
  installed(site);
  const r = launcherSync(site, '_sparkeys', ['signin', provider, ...(account ? [account] : [])], secret);
  if (r.status !== 0) throw new Error((r.stderr || 'The sign-in was not stored.').trim().replace(/^spar-player-launch: /, ''));
  return r.stdout.trim();
}

// The one admin command, pinned to the installed spar commit so nothing local changes what runs as root.
function setupCommand(owner = os.userInfo().username, repo = path.join(__dirname, '..', '..')) {
  if (!/^[a-z_][a-z0-9_.-]{0,31}$/.test(owner) || owner === 'root' || owner.startsWith('_spar')) throw new Error('Unexpected user name ' + owner);
  const options = { encoding: 'utf8', env: require('../run').playerEnv() };
  const head = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], options);
  const dirty = spawnSync('git', ['-C', repo, 'status', '--porcelain'], options);
  const commit = head.stdout?.trim();
  // The commit must already be on main as this checkout last fetched it, so the URL serves merged code.
  const merged = spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', 'HEAD', 'refs/remotes/origin/main'], options);
  const origin = spawnSync('git', ['-C', repo, 'config', '--local', '--get-all', 'remote.origin.url'], options);
  if (head.status !== 0 || !/^[0-9a-f]{40}$/.test(commit) || dirty.stdout?.trim() || merged.status !== 0 || origin.status !== 0 || !/^(https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)spar-ai-app\/spar(\.git)?$/.test((origin.stdout || '').trim())) {
    throw new Error('spar is not a clean git checkout of a commit on main, so there is no commit to pin the setup to. Install spar from a clone of main (git pull) and try again.');
  }
  return "sudo sh -c 'curl -fsSL https://raw.githubusercontent.com/spar-ai-app/spar/" + commit +
    '/scripts/ct6c-setup.sh -o /var/root/ct6c-setup.sh && sh /var/root/ct6c-setup.sh --owner ' + owner + "'";
}

module.exports = { POOL, SITE, NotReady, installed, acquire, stop, selftest, prepare, readOwned, bundleEntries, pinToPool, run, signin,
  setupCommand, REPLY_CAP };

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const filename = /^([1-9]\d*)-[a-f0-9-]{36}\.(json|tmp)$/;
const playerId = /^[^\s\p{Cc}\p{Cf},]+$/u;

function directory(create) {
  const home = os.homedir();
  if (!path.isAbsolute(home)) throw new Error('The home directory must be an absolute path.');
  const base = path.join(home, '.spar');
  const dir = path.join(base, 'active');
  for (const folder of [base, dir]) {
    if (create) {
      try { fs.mkdirSync(folder, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const info = fs.lstatSync(folder);
    if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o022)))) {
      throw new Error('The active match registry needs a private directory owned by the current user.');
    }
    if (create && folder === dir && process.getuid && (info.mode & 0o777) !== 0o700) {
      fs.chmodSync(dir, 0o700);
    }
  }
  return dir;
}

function remove(file) {
  try { fs.unlinkSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function pidAlive(pid, kill = process.kill) {
  // Node supports checking PID existence with signal 0 on Windows too.
  try { kill(pid, 0); return true; }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

function read(dir, ownFile) {
  const matches = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = filename.exec(entry.name);
    if (!name || !entry.isFile()) continue;
    const pid = Number(name[1]);
    if (pid > 0x7fffffff) continue;
    const file = path.join(dir, entry.name);
    if (file === ownFile) continue;
    if (!pidAlive(pid)) {
      remove(file);
      continue;
    }
    if (name[2] !== 'json') continue;
    let record;
    try { record = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) continue; throw error; }
    if (record?.pid === pid && Array.isArray(record.players) &&
        record.players.every(id => typeof id === 'string' && playerId.test(id))) matches.push(record);
  }
  return matches;
}

function activeMatches() {
  try { return read(directory(false)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function sameRepo(a, b) {
  if (a === b) return true;
  try {
    const left = fs.statSync(a, { bigint: true });
    const right = fs.statSync(b, { bigint: true });
    return left.ino !== 0n && left.ino === right.ino && left.dev === right.dev;
  } catch { return false; }
}

const labels = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };
const names = ids => [...new Set(ids)].sort().map(id => Object.hasOwn(labels, id) ? labels[id] : id).join(', ');

function overlapWarning(matches, players) {
  if (!matches.length) return null;
  const shared = matches.filter(match => match.players.some(id => players.includes(id)));
  const count = matches.length;
  const running = count === 1 ? '1 other match is running' : `${count} other matches are running`;
  if (!shared.length) return running + '.';
  const ids = names(shared.flatMap(match => match.players.filter(id => players.includes(id))));
  if (shared.length !== count) return `${running}. ${shared.length} also use${shared.length === 1 ? 's' : ''} ${ids}. They share ${ids} usage limits.`;
  return `${running} and also use${count === 1 ? 's' : ''} ${ids}. They share ${ids} usage limits.`;
}

function activeSummary() {
  try {
    const matches = activeMatches();
    const players = names(matches.flatMap(match => match.players));
    return `Active matches: ${matches.length}${players ? ` (${players})` : ''}`;
  } catch {
    return 'Active matches: unavailable';
  }
}

const signals = { SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143 };
const handlers = new Map();
const registrations = new Set();
const releaseAll = () => { for (const release of registrations) release(); };

function releaseOnExit(release) {
  if (!registrations.size) {
    process.once('exit', releaseAll);
    for (const [signal, code] of Object.entries(signals)) {
      if (signal === 'SIGQUIT' && process.platform === 'win32') continue;
      const handler = () => {
        // Let the CLI or connector finish its own child-process and ledger cleanup.
        if (process.listenerCount(signal) === 1) process.exit(code);
      };
      handlers.set(signal, handler);
      process.on(signal, handler);
    }
  }
  registrations.add(release);
}

function registerMatch(players, repo) {
  const dir = directory(true);
  const stem = path.join(dir, `${process.pid}-${randomUUID()}`);
  const tmp = stem + '.tmp';
  const file = stem + '.json';
  const record = { pid: process.pid, started_at: new Date().toISOString(), mode: repo ? 'code' : 'chat',
    players: [...new Set(players)], ...(repo && { repo: fs.realpathSync(repo) }) };
  const release = () => {
    try { remove(file); }
    catch { return; } // Keep the exit handler so a transient failure can be retried.
    registrations.delete(release);
    if (!registrations.size) {
      process.off('exit', releaseAll);
      for (const [signal, handler] of handlers) process.off(signal, handler);
      handlers.clear();
    }
  };

  try {
    fs.writeFileSync(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
    releaseOnExit(release);
    // Publish first so racing code matches cannot both see an empty folder.
    const others = read(dir, file);
    if (repo && others.some(match => match.mode === 'code' && typeof match.repo === 'string' && sameRepo(record.repo, match.repo))) {
      throw new Error('Another code match is already working in this folder. Wait for it or use a separate clone.');
    }
    return { release, warning: overlapWarning(others, players) };
  } catch (error) {
    release();
    try { remove(tmp); } catch { /* a reader can clear it once the process exits */ }
    throw error;
  }
}

module.exports = { registerMatch, activeMatches, activeSummary, pidAlive };

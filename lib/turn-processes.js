'use strict';

// Finds and ends what a turn started on macOS and Linux, also outside its process group.
// See docs/DECISIONS.md, decision 47.
const cp = require('node:child_process');
const fs = require('node:fs');

const LINUX = process.platform === 'linux';
const LIST = ['-axo', 'pid=,ppid=,pgid=,stat=,lstart='];
const psOptions = timeout => ({ encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' }, timeout, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 });

function ps(args, timeout = 2000) {
  const { pid, status, stdout } = cp.spawnSync('/bin/ps', args, psOptions(timeout));
  return { pid, text: status === 0 ? stdout : null };
}
function psLater(args) {
  return new Promise(resolve => {
    const child = cp.execFile('/bin/ps', args, psOptions(2000), (error, stdout) => resolve({ pid: child.pid, text: error ? null : stdout }));
  });
}

// pid -> { parent, group, start }, without zombies and without the ps that made the list.
// null when it cannot be the whole list: this process is always in it.
function parsePs({ pid: own, text }) {
  const table = new Map();
  for (const line of (text ?? '').split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*\S)/.exec(line);
    if (!match || match[4].startsWith('Z') || Number(match[1]) === own) continue;
    table.set(Number(match[1]), { parent: Number(match[2]), group: Number(match[3]), start: match[5] });
  }
  return table.has(process.pid) ? table : null;
}
function readProc() {
  const table = new Map();
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      // The name can contain spaces and closing parentheses.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (fields[0] !== 'Z') table.set(Number(name), { parent: Number(fields[1]), group: Number(fields[2]), start: fields[19] });
    } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error; }
  }
  return table.has(process.pid) ? table : null;
}
function list(timeout) {
  try { return LINUX ? readProc() : process.platform === 'darwin' ? parsePs(ps(LIST, timeout)) : null; }
  catch { return null; }
}

// One PID per ps call, so text in one program's environment cannot name another PID.
const environmentArgs = pid => ['-Eww', '-p', String(pid)];
function environment(pid, timeout) {
  try { return LINUX ? fs.readFileSync(`/proc/${pid}/environ`, 'utf8') : ps(environmentArgs(pid), timeout).text; }
  catch { return null; }
}

// Drops what is gone, then adds every child and group member of a known program until nothing is new.
function absorb(table, known, groups) {
  for (const [pid, start] of known) if (table.get(pid)?.start !== start) known.delete(pid);
  const present = new Set([...table.values()].map(row => row.group));
  for (const group of groups) if (!present.has(group)) groups.delete(group);
  // A known program can have moved to a group of its own since the last list.
  for (const pid of known.keys()) { const { group } = table.get(pid); if (group > 1) groups.add(group); }
  for (let added = true; added;) {
    added = false;
    for (const [pid, row] of table) {
      if (pid === 1 || pid === process.pid || known.has(pid) || !(known.has(row.parent) || groups.has(row.group))) continue;
      known.set(pid, row.start);
      if (row.group > 1) groups.add(row.group);
      added = true;
    }
  }
}

const UNLISTED = 'could not list running programs', LATE = 'ran out of time while ending a turn';
const warned = new Set();
function warn(reason) {
  if (warned.has(reason)) return;
  warned.add(reason);
  process.stderr.write(`spar ${reason}, so a program that a turn moved out of its process group may keep running.\n`);
}
const kill = pid => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone, or not ours to signal */ } };

// id: this turn's own ID in SPAR_TURN_ID. Call it before the turn starts, because it notes what already runs.
function turnProcesses(id) {
  const before = list(), able = Boolean(before);
  const ownGroup = before?.get(process.pid).group ?? process.pid;
  const known = new Map(), groups = new Set(), checked = new Set();
  let root, timer, busy = false, ends = 0;
  if (!able) warn(UNLISTED);

  const learn = table => {
    // Until Node has collected the root, its PID cannot belong to another program.
    const row = root && root.exitCode == null && root.signalCode == null && table.get(root.pid);
    if (row) known.set(root.pid, row.start);
    absorb(table, known, groups);
  };
  const key = (pid, row) => pid + ' ' + row.start;
  const unchecked = table => !id ? [] : [...table].filter(([pid, row]) => pid !== 1 && pid !== process.pid && !known.has(pid) &&
    (LINUX || row.parent === 1) && before.get(pid)?.start !== row.start && !checked.has(key(pid, row))).map(([pid]) => pid);
  const check = (table, pid, text) => {
    if (!text) return;
    const row = table.get(pid);
    checked.add(key(pid, row));
    if (!text.includes(id)) return;
    known.set(pid, row.start);
    if (row.group > 1) groups.add(row.group);
    absorb(table, known, groups);
  };

  // Records descendants while their parents live. Asynchronous on macOS, so the animation does not stall.
  const refresh = async () => {
    if (busy) return;
    busy = true;
    const round = ends, stale = () => !timer || round !== ends;
    try {
      const table = LINUX ? list() : parsePs(await psLater(LIST));
      if (!table || stale()) return;
      learn(table);
      for (const pid of unchecked(table)) {
        const text = LINUX ? environment(pid) : (await psLater(environmentArgs(pid))).text;
        if (stale()) return;
        check(table, pid, text);
      }
    } catch { /* the next round tries again */ } finally { busy = false; }
  };

  return {
    able,
    start(child, { sample = true } = {}) {
      root = child;
      if (child.pid > 1) groups.add(child.pid);
      if (sample && able) timer = setInterval(refresh, 1000).unref();
    },
    // Kills until a fresh list shows nothing new. True only when no program of the turn is left.
    end(until = Date.now() + 3000) {
      ends++;
      const killed = new Set();
      while (true) {
        const left = until - Date.now();
        const table = able && left > 0 ? list(Math.min(left, 2000)) : null;
        if (!table) {
          warn(able && left <= 0 ? LATE : UNLISTED);
          for (const group of groups) if (group !== ownGroup) kill(-group);
          return false;
        }
        learn(table);
        let complete = true, fresh = false, alive = false;
        // Time can run out here. The turn's own programs are among the newest, which mostly have the highest PIDs.
        for (const pid of unchecked(table).sort((a, b) => b - a)) {
          const time = until - Date.now();
          if (time <= 0) { complete = false; break; }
          if (!known.has(pid)) check(table, pid, environment(pid, Math.min(time, 1000)));
        }
        for (const [pid, start] of known) {
          if (pid === process.pid) continue;
          alive = true;
          if (!killed.has(pid + ' ' + start)) fresh = true;
          killed.add(pid + ' ' + start);
          kill(pid);
        }
        if (!fresh) {
          if (!complete) warn(LATE);
          return complete && !alive;
        }
      }
    },
    close() {
      clearInterval(timer);
      timer = undefined;
    },
  };
}

module.exports = { turnProcesses, absorb };

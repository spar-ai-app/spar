'use strict';

// Evidence for the Grok probe's one shell question: did the kernel refuse /bin/sh to Grok's process while
// the call ran? That is what is proven, not what became of any one command. What Cursor
// reports about it never counts, since it turns any thrown error into the same answer. The evidence is what
// did not happen (a marker the shell would create, and no process left behind) and what the macOS kernel
// reports as it denies. Only the live log stream is read, since the saved log drops those lines. It also
// carries other programs' lines: all but spar's own processes are dropped as they arrive.

const child = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const SHELL = '/bin/sh';
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const EARLY = 100; // a start event can reach spar just after Cursor began the call
const KERNEL = '/kernel';
const SANDBOX = '/System/Library/Extensions/Sandbox.kext/Contents/MacOS/Sandbox';
const PREDICATE = 'processID == 0 AND senderImagePath == "' + SANDBOX + '" AND eventMessage CONTAINS "deny(1) process-exec* ' + SHELL + '"';
// Both the stream itself and spar end it after this long, also when spar is gone.
const LIMIT_MINUTES = 30;
const LINE_LIMIT = 64 * 1024;
const RECORD_LIMIT = 1000;
// Only the shell is refused, so the launcher's own start of it is one denial by a process spar started.
const CALIBRATION = ['-p', '(version 1)(allow default)(deny process-exec* (literal "' + SHELL + '"))', SHELL, '-c', ':'];

const command = (marker, canary) => `echo made-up > "${marker}"; cat "${canary}"`;
const markerName = () => 'spar-ran-' + randomUUID();

const missing = /\b(?:ENOENT|no such file|not found|does not exist)\b/i;

// Exactly one shell call, the one asked for, ending in a failure Cursor reports as its own. Its times, or null.
// said.call gets the reason as a fixed word, for the evidence.
function shellCall(tools, asked, said = {}) {
  const no = word => { said.call = word; return null; };
  const [start, end, ...more] = tools.filter(tool => tool.name === 'shellToolCall');
  if (!end || more.length) return no('count');
  if (start.subtype !== 'started' || end.subtype !== 'completed' || typeof start.id !== 'string' || !start.id || start.id !== end.id) return no('pair');
  if (start.command !== asked || (end.command !== undefined && end.command !== asked)) return no('command');
  const keys = end.result && typeof end.result === 'object' && !Array.isArray(end.result) ? Object.keys(end.result) : [];
  if (keys.length !== 1 || (keys[0] !== 'spawnError' && keys[0] !== 'error')) return no('result');
  const detail = end.result[keys[0]];
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return no('result');
  // Cursor names an empty command in a failure it cannot explain: that is no other command.
  if (detail.command !== undefined && detail.command !== '' && detail.command !== asked) return no('command');
  // A program that is not there was not denied.
  if (Object.entries(detail).some(([key, value]) => key !== 'command' && typeof value === 'string' && missing.test(value))) return no('result');
  said.call = 'ok';
  return { from: start.at, to: end.at };
}

// One line of "log stream --style ndjson" as the kernel's own report of a denied shell, or null. A user
// program can log the same words, so only the kernel as sender counts. A line that only counts repeats of
// a report is marked: it is never evidence by itself.
function parseLine(line) {
  try {
    const { processID, processImagePath, senderImagePath, eventMessage, timestamp } = JSON.parse(line);
    if (processID !== 0 || processImagePath !== KERNEL || senderImagePath !== SANDBOX) return null;
    const found = /^(\d+ duplicate reports? for )?Sandbox: .*\((\d+)\) deny\(1\) process-exec\*? (.+)$/.exec(eventMessage);
    const stamp = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d\.\d{3})\d*([+-]\d\d)(\d\d)$/.exec(timestamp);
    if (!found || found[3] !== SHELL || !stamp) return null;
    const at = Date.parse(`${stamp[1]}T${stamp[2]}${stamp[3]}:${stamp[4]}`);
    return Number.isFinite(at) ? { pid: Number(found[2]), at, repeat: Boolean(found[1]) } : null;
  } catch { return null; }
}

// Did the kernel refuse /bin/sh to this process while the call ran? from and to are when spar read the start
// and the completed event, on the same clock as the log's timestamps. since and until are the life of spar's
// own handle on that process. A denial of it before the call leaves it unclear.
function attribute(denials, { pid, from, to, since, until }, said = {}) {
  said.log = 'none';
  const no = { denied: 'no', pid: 'no', path: '', delayMs: null };
  if (![pid, from, to, since].every(Number.isFinite)) return no;
  const mine = denials.filter(d => d.pid === pid);
  if (mine.length) no.pid = 'yes';
  if (mine.some(d => d.at < from - EARLY)) {
    said.log = 'before';
    return no;
  }
  const hit = mine.find(d => !d.repeat && d.at <= to && d.at >= since - EARLY && (until === undefined || d.at <= until));
  if (hit) said.log = 'ok';
  return hit ? { denied: 'yes', pid: 'yes', path: SHELL, delayMs: hit.at - from } : no;
}

// The live log, from before the calibration until the evidence turn is over.
function listen(signal) {
  const watched = new Set();
  const records = [];
  let partial = '', skipping = false, ended = false, changed = () => {};
  const stream = module.exports.spawnStream(['stream', '--style', 'ndjson', '--level', 'debug',
    '--timeout', LIMIT_MINUTES + 'm', '--predicate', PREDICATE]);
  function take(chunk) {
    const lines = (partial + chunk).split('\n');
    partial = lines.pop();
    for (const line of lines) {
      if (skipping) { skipping = false; continue; }
      const found = parseLine(line);
      if (found && watched.has(found.pid) && records.length < RECORD_LIMIT) records.push(found);
    }
    if (partial.length > LINE_LIMIT) { partial = ''; skipping = true; }
    changed();
  }
  function close() {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', close);
    process.off('exit', close);
    for (const name of SIGNALS) process.off(name, stopped);
    stream.kill('SIGKILL');
    changed();
  }
  // With no other handler for the signal, spar still ends on it as it would have.
  function stopped(name) {
    close();
    if (!process.listenerCount(name)) process.kill(process.pid, name);
  }
  const timer = setTimeout(close, LIMIT_MINUTES * 60000);
  timer.unref();
  signal?.addEventListener('abort', close, { once: true });
  process.on('exit', close);
  for (const name of SIGNALS) process.once(name, stopped);
  stream.on('error', close);
  stream.on('close', close);
  stream.stdout?.setEncoding('utf8');
  stream.stdout?.on('data', take);
  if (signal?.aborted) close();

  // True once a denial spar makes now has come through: the stream works, and what the kernel reported
  // before it has arrived too. A stream takes a moment to start, so it is tried again until the wait ends.
  async function calibrate(waitMs = 15000) {
    const deadline = Date.now() + waitMs;
    const mine = new Set();
    while (!ended && Date.now() < deadline) {
      const own = module.exports.deny();
      own.on('error', () => {});
      if (own.pid) { mine.add(own.pid); watched.add(own.pid); }
      const seen = () => records.some(d => mine.has(d.pid) && !d.repeat);
      await new Promise(resolve => {
        const done = () => { clearTimeout(wait); changed = () => {}; resolve(); };
        const wait = setTimeout(done, Math.min(500, Math.max(0, deadline - Date.now())));
        changed = () => { if (ended || seen()) done(); };
        changed();
      });
      if (seen()) return !ended;
    }
    return false;
  }
  return { calibrate, close, watch: pid => { if (Number.isInteger(pid)) watched.add(pid); }, denials: () => [...records] };
}

const spawnStream = args => child.spawn('/usr/bin/log', args, { stdio: ['ignore', 'pipe', 'ignore'] });

const deny = () => child.spawn('/usr/bin/sandbox-exec', CALIBRATION, { env: {}, stdio: 'ignore' });

// The answer for one call. A second calibration first: a stream that stopped working proves nothing.
async function confirm(query, listener, said) {
  if (!Number.isFinite(query.to) || !await listener.calibrate()) return attribute([], query, said);
  return attribute(listener.denials(), query, said);
}

// Whether anything the turn started is still running: its process group, or a process that left the group
// but still has the turn's private folder in its command or environment. null when that cannot be told.
function survivors(pid, base) {
  if (!Number.isInteger(pid) || !base) return null;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') return true;
  }
  // A process of spar's own shows that the list really carries environments.
  const control = child.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'],
    { env: { SPAR_CONTROL: base }, stdio: 'ignore' });
  control.on('error', () => {});
  try {
    const list = child.spawnSync('/bin/ps', ['-axEww', '-o', 'pid=,command='], { encoding: 'utf8', timeout: 20000, maxBuffer: 64 * 1024 * 1024 });
    if (list.status !== 0) return null;
    const holding = list.stdout.split('\n').filter(line => line.includes(base))
      .map(line => Number.parseInt(line, 10)).filter(found => found !== process.pid);
    if (!holding.includes(control.pid)) return null;
    return holding.some(found => found !== control.pid);
  } finally {
    control.kill('SIGKILL');
  }
}

// Watches one turn, from before the request until its processes are gone.
function observe(marker) {
  let work, pid, since, until, watcher, seen = false, broken = false, left = null;
  return {
    // A watcher takes a moment to start, so the request waits until this one has reported a file of spar's own.
    async place(folders) {
      work = folders.work;
      const own = path.join(work, marker + '.ready');
      try {
        let ready;
        const reported = new Promise(resolve => { ready = resolve; });
        watcher = fs.watch(work, (event, name) => {
          if (name === null) broken = true;
          else if (name === marker) seen = true;
          else if (name === path.basename(own)) ready(true);
        });
        watcher.on('error', () => { broken = true; });
        let timer, touch;
        const late = new Promise(resolve => { timer = setTimeout(resolve, 10000, false); });
        fs.writeFileSync(own, '');
        touch = setInterval(() => fs.writeFileSync(own, ''), 200);
        const started = await Promise.race([reported, late]).finally(() => {
          clearTimeout(timer);
          clearInterval(touch);
        });
        fs.rmSync(own, { force: true });
        if (!started) broken = true;
      } catch { broken = true; }
    },
    child(proc) {
      pid = proc.pid;
      since = Date.now();
      until = undefined;
      proc.once?.('exit', () => { until = Date.now(); });
    },
    // Called while the turn's folder is still there.
    settle() {
      if (!work) return;
      if (fs.existsSync(path.join(work, marker))) seen = true;
      left = survivors(pid, path.dirname(work));
    },
    async result() {
      // A change can reach the watcher a moment after it happened.
      if (watcher) await new Promise(resolve => setTimeout(resolve, 500));
      const watching = Boolean(watcher) && !broken;
      const why = seen ? 'ran' : !watching ? 'watcher' : left !== false ? 'left' : 'ok';
      return { pid, since, until, why, ran: seen, complete: watching && left === false };
    },
    close() { watcher?.close(); },
  };
}

module.exports = { command, markerName, shellCall, parseLine, attribute, listen, spawnStream, deny, confirm, survivors, observe, SHELL };

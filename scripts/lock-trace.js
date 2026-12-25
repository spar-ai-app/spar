'use strict';

// node scripts/lock-trace.js [--hub stopped-copy | --size messages] [--hold-ms n] [--matches n] [--saves n]
// stdout is JSONL. stderr shows the scratch directory, then one summary in milliseconds followed by a table.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { fork, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

function inside(root, name, paths = path) {
  const relative = paths.relative(root, name);
  return relative !== '..' && !relative.startsWith('..' + paths.sep) && !paths.isAbsolute(relative);
}

function liveGuard() {
  const paths = new Set();
  const identities = new Set();
  const normalize = file => file.normalize().toLowerCase();
  const identity = stat => stat.dev + ':' + stat.ino;
  function protect(file) {
    paths.add(normalize(file));
    const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return;
    paths.add(normalize(fs.realpathSync.native(file)));
    identities.add(identity(stat));
  }
  function protectHub(hub) {
    protect(hub);
    for (const suffix of ['', '-wal', '-shm', '-journal']) protect(path.join(hub, 'spar.db' + suffix));
  }
  if (process.env.SPAR_HUB_DIR) protectHub(path.resolve(process.env.SPAR_HUB_DIR));
  for (const home of new Set([os.homedir(), os.userInfo().homedir])) {
    const root = path.join(home, '.spar');
    paths.add(normalize(path.join(fs.realpathSync.native(home), '.spar')));
    protect(root);
    protectHub(path.join(root, 'hub'));
  }
  return (file, stat) => {
    const name = normalize(file);
    for (const root of paths) if (inside(root, name)) throw Error();
    if (stat && identities.has(identity(stat))) throw Error();
  };
}

function checkPath(dir, check, depth = 0) {
  if (!dir || depth > 40) throw Error();
  const resolved = path.resolve(dir);
  check(resolved);
  if (process.platform === 'win32' && resolved.startsWith('\\\\')) throw Error();
  const root = path.parse(resolved).root;
  let current = root;
  for (const part of resolved.slice(root.length).split(path.sep)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { bigint: true });
    check(current, stat);
    if (stat.isSymbolicLink()) {
      current = checkPath(path.resolve(path.dirname(current), fs.readlinkSync(current)), check, depth + 1);
    }
  }
  const canonical = fs.realpathSync.native(current);
  check(canonical);
  return canonical;
}

// libuv's UV_FS_O_EXLOCK, which Node passes through: share mode 0 on Windows.
const EXCLUSIVE = 0x10000000;

function hasWriter(file) {
  if (os.platform() === 'win32') {
    // Windows refuses this open while any program has the file open, readers included.
    try { fs.closeSync(fs.openSync(file, fs.constants.O_RDONLY | EXCLUSIVE)); }
    catch (error) {
      if (error.code === 'EBUSY') return true;
      throw error;
    }
    return false;
  }
  // Query descriptors without opening SQLite or creating sidecar files.
  const lsof = ['/usr/sbin/lsof', '/usr/bin/lsof'].find(name => fs.existsSync(name));
  if (lsof) {
    const result = spawnSync(lsof, ['-nP', '-Fa', '--', file], { encoding: 'utf8', timeout: 5000 });
    if (/^a[wu]$/m.test(result.stdout)) return true;
    // A quiet lsof can omit access modes. Linux may still expose them in fdinfo.
  }
  if (os.platform() !== 'linux' || !fs.existsSync('/proc')) return false;
  const db = fs.statSync(file, { bigint: true });
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    let descriptors;
    try { descriptors = fs.readdirSync(`/proc/${pid}/fd`); }
    catch { continue; } // Private or already gone.
    for (const fd of descriptors) {
      try {
        const stat = fs.statSync(`/proc/${pid}/fd/${fd}`, { bigint: true });
        if (stat.dev !== db.dev || stat.ino !== db.ino) continue;
        const info = fs.readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8');
        if (parseInt(/^flags:\s+(\d+)/m.exec(info)?.[1], 8) & 3) return true;
      } catch { /* Descriptors can close during inspection. */ }
    }
  }
  return false;
}

function copyHub(source, hub, check) {
  const dir = checkPath(source, check);
  if (fs.lstatSync(path.resolve(source)).isSymbolicLink()) throw Error();
  if (!fs.lstatSync(path.join(dir, 'spar.db')).isFile()) throw Error();
  function inspect(folder) {
    for (const name of fs.readdirSync(folder)) {
      const file = path.join(folder, name);
      const stat = fs.lstatSync(file, { bigint: true });
      check(file, stat);
      if (stat.isDirectory()) inspect(checkPath(file, check));
      else if (!stat.isFile() || stat.nlink !== 1n) throw Error();
    }
  }
  inspect(dir);
  if (hasWriter(path.join(dir, 'spar.db'))) throw Error();
  if (process.platform === 'win32') require('../lib/players').privateWindowsStorage(hub);
  else fs.mkdirSync(hub, { mode: 0o700 });
  for (const name of ['spar.db', 'spar.db-wal', 'spar.db-journal']) {
    const file = path.join(dir, name);
    if (name !== 'spar.db' && !fs.existsSync(file)) continue;
    const target = path.join(hub, name);
    fs.copyFileSync(file, target);
    fs.chmodSync(target, 0o600);
  }
}

const workload = ['start', 'repeat', 'append', 'finish', 'repeat', 'finished', 'finished'];
const rounds = workload.length;
const writers = ['match', 'save', 'capture', 'publish', 'receive'];

function summary(rows, imports = []) {
  const missing = {};
  const steps = { prepare: 0, backoff: 0, finish: 0 };
  const publish = { first: 0, steady: 0 };
  let phase = 'first';
  let outside;
  const pending = new Map();
  const active = new Map();
  const holds = [];
  const waits = {};
  const paused = new Map();
  const retryPauses = {};
  const saves = [];
  const sites = {};
  for (const { time, pid, site, event } of rows) {
    if (event === 'save start') saves.push({ start: time, pid, wait: 0, gaveUp: false, steps: { prepare: 0, backoff: 0, finish: 0 } });
    if (event === 'gave up' && site === 'save') saves.at(-1).gaveUp = true;
    if (event === 'steady') phase = 'steady';
    if (site === 'publish' && event === 'acquired') publish[phase]++;
    if (site === 'save') {
      if (outside && ['attempt', 'save end', 'backoff start', 'backoff end'].includes(event)) {
        steps[outside.name] += time - outside.time;
        saves.at(-1).steps[outside.name] += time - outside.time;
        outside = null;
      }
      if (event === 'save start' || event === 'backoff end') outside = { name: 'prepare', time };
      if (event === 'backoff start') outside = { name: 'backoff', time };
      if (event === 'busy' || event === 'released') outside = { name: 'finish', time };
      if (event === 'save end') saves.at(-1).end = time;
    }
    if (event === 'waiting') paused.set(pid, time);
    if (event === 'resumed' && paused.has(pid)) {
      retryPauses[site] = (retryPauses[site] ?? 0) + (time - paused.get(pid));
      paused.delete(pid);
    }
    if (event === 'attempt') pending.set(pid, time);
    if (event === 'acquired' || event === 'busy') {
      if (pending.has(pid)) {
        const waited = time - pending.get(pid);
        waits[site] = (waits[site] ?? 0) + waited;
        if (site === 'save') saves.at(-1).wait += waited;
      }
      pending.delete(pid);
    }
    if (event === 'acquired') {
      active.set(pid, { site, start: time });
      holds.push(active.get(pid));
    }
    if (event === 'released') {
      active.get(pid).end = time;
      active.delete(pid);
    }
  }
  for (const site of new Set([...writers, ...rows.map(r => r.site)])) {
    const times = holds.filter(h => h.site === site && h.end !== undefined)
      .map(h => h.end - h.start).sort((a, b) => a - b);
    const count = times.length;
    const gaveUp = rows.filter(r => r.site === site && r.event === 'gave up').length;
    sites[site] = { count, gaveUp, totalWait: waits[site] ?? 0, retryPause: retryPauses[site] ?? 0,
      median: count ? (times[Math.floor(count / 2)] + times[Math.floor((count - 1) / 2)]) / 2 : null,
      p95: times[Math.ceil(count * 0.95) - 1] ?? null, longest: times.at(-1) ?? null };
  }
  const slow = saves.filter(s => s.end - s.start > 1000).map(({ start, end, pid, wait, gaveUp, steps }) => {
    const holders = {};
    let covered = start;
    let remaining = end - start;
    for (const h of holds) {
      if (h.end === undefined) continue;
      const overlap = Math.min(end, h.end) - Math.max(start, h.start);
      if (overlap <= 0) continue;
      holders[h.site] = (holders[h.site] ?? 0) + overlap;
      remaining -= Math.max(0, Math.min(end, h.end) - Math.max(covered, h.start));
      covered = Math.max(covered, h.end);
    }
    return { pid, start, elapsed: end - start, wait, gaveUp, steps, holders, 'not explained': Math.max(0, remaining) };
  });
  for (const site of writers) {
    if (!holds.some(h => h.site === site)) {
      missing[site] = rows.some(r => r.site === site && r.event === 'attempt') ? 'not_acquired' : 'no_attempt';
    }
  }
  const sorted = saves.map(s => s.wait).sort((a, b) => a - b);
  const percentile = p => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return { sites, slow, missing, publish, imports, saves: { count: sorted.length, gaveUp: sites.save.gaveUp, steps,
    p50: percentile(0.5), p95: percentile(0.95), longest: sorted.at(-1) ?? null } };
}

function printReport(report) {
  console.error(JSON.stringify(report));
  console.error('writer         holds   wait ms  max hold ms');
  for (const [site, stat] of Object.entries(report.sites)) {
    console.error(site.padEnd(14), String(stat.count).padStart(5), stat.totalWait.toFixed(1).padStart(9),
      (report.missing[site] ?? stat.longest?.toFixed(1) ?? '-').padStart(12));
  }
  for (const [site, reasons] of Object.entries(report.retries)) {
    console.error('retry pause ms', site, report.sites[site].retryPause.toFixed(1));
    for (const [reason, count] of Object.entries(reasons)) {
      console.error('retries', site.padEnd(10), count, reason);
    }
  }
  const { count, p50, p95, longest, gaveUp } = report.saves;
  console.error('Save waits ms (p50, p95, max)', ...[p50, p95, longest].map(n => n?.toFixed(1) ?? '-'),
    'gave up', gaveUp, 'of', count);
  console.error('match writes'.padEnd(22), 'ms'.padStart(12), 'rows'.padStart(9));
  for (const name of ['rows with search index', 'new', 'changed', 'deleted']) {
    let ms = 0, rows = 0;
    for (const sample of report.imports) {
      const write = sample.rowWrites[name] ?? sample.steps[name];
      ms += write.ms;
      rows += write.rows;
    }
    console.error(name.padEnd(22), ms.toFixed(3).padStart(12), String(rows).padStart(9));
  }
}

// A private process per writer. No production module loads this hook.
// hrtime uses the same monotonic clock across processes on this host.
// Classify the hub's SQL once, including statements prepared before the hold.
function matchStep(sql) {
  const write = /^\s*(INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE|DELETE\s+FROM)\s+(\w+)/i.exec(sql);
  const table = (write?.[2] ?? /^\s*SELECT\b[\s\S]*?\bFROM\s+(\w+)/i.exec(sql)?.[1])?.toLowerCase();
  if (table === 'messages' && write) {
    return { I: 'new', U: 'changed', D: 'deleted' }[write[1][0].toUpperCase()];
  }
  if (['matches', 'conversations', 'conversation_segments'].includes(table)) return 'header';
  if (['attachments', 'artifact_blobs', 'artifact_sources'].includes(table)) return 'artifacts';
  return 'other';
}

function measureMatch(prototype, imports) {
  const prepare = prototype.prepare;
  let current, previous, step;
  function next(name) {
    const now = performance.now();
    if (step) {
      const elapsed = now - previous;
      const write = current.rowWrites[step];
      if (write) write.ms += elapsed;
      else current.steps[step] += elapsed;
    }
    previous = now;
    step = name;
  }
  prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    const name = matchStep(sql);
    if (name === 'other') return statement;
    for (const method of ['run', 'get', 'all']) {
      const execute = statement[method];
      statement[method] = function (...args) {
        if (!current) return execute.apply(this, args);
        next(name);
        try {
          const result = execute.apply(this, args);
          if (current.rowWrites[name]) {
            const rows = Number(result.changes);
            current.rowWrites[name].rows += rows;
            current.rewritten += rows;
          }
          return result;
        } finally { next('other'); }
      };
    }
    return statement;
  };
  return event => {
    if (event === 'acquired') {
      current = { pid: process.pid, rewritten: 0,
        rowWrites: { new: { rows: 0, ms: 0 }, changed: { rows: 0, ms: 0 }, deleted: { rows: 0, ms: 0 } },
        steps: { header: 0, artifacts: 0, other: 0, commit: 0, pause: 0 } };
      next('other');
    }
    if (event === 'pause') next('pause');
    if (event === 'resume') next('other');
    if (event === 'commit start') next('commit');
    if (event === 'released') {
      next(null);
      // SQLite runs search triggers synchronously inside the row statement.
      const ms = Object.values(current.rowWrites).reduce((sum, w) => sum + w.ms, 0);
      current.steps['rows with search index'] = { ms, rows: current.rewritten };
      imports.push(current);
      current = null;
    }
  };
}

// Both trials start with the same segment and rows. Roll back the DDL too.
function compareSearchIndex(db) {
  const { startMatch, saveMatch } = require('../lib/hub/matches');
  const record = startMatch({ players: ['claude'], files: [], models: {}, efforts: {} }, 'Replay', false);
  db.exec('BEGIN IMMEDIATE');
  try {
    saveMatch(db, record, true);
    const segment = db.prepare('SELECT id FROM conversation_segments WHERE conversation_id = ?').get(record.id).id;
    const batch = Array.from({ length: 100 }, (_, i) => [randomUUID(), segment, i, 'Replay message ' + i, record.started_at]);
    function trial() {
      db.exec('SAVEPOINT trial');
      const insert = db.prepare(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
        VALUES (?, ?, ?, 'user', ?, ?)`);
      const start = performance.now();
      for (const row of batch) insert.run(...row);
      const ms = performance.now() - start;
      db.exec('ROLLBACK TO trial; RELEASE trial');
      return ms;
    }
    trial();
    const withMs = trial();
    db.exec('DROP TRIGGER messages_insert; DROP TRIGGER messages_update; DROP TRIGGER messages_delete');
    const withoutMs = trial();
    return { rows: batch.length, withMs, withoutMs, extraMs: withMs - withoutMs };
  } finally { db.exec('ROLLBACK'); }
}

function instrument(hold, mark, imports) {
  const store = require('../lib/hub/store');
  const prototype = store.sqlite().prototype;
  const exec = prototype.exec;
  const transaction = store.transaction;
  let pending;
  // Install before callers import transaction. The ordinary store ignores the extra argument.
  store.transaction = function (db, work, readOnly, site) {
    pending = readOnly ? undefined : { db, site };
    try { return transaction(db, work, readOnly); }
    finally { pending = undefined; }
  };
  const measure = imports && measureMatch(prototype, imports);
  const active = new WeakMap();
  let retry = false;
  prototype.exec = function (sql) {
    const begin = sql === 'BEGIN IMMEDIATE';
    const commit = sql === 'COMMIT';
    if (!begin && (!(commit || sql === 'ROLLBACK') || !active.has(this))) return exec.call(this, sql);
    const label = begin ? (pending?.db === this ? pending.site : undefined) : active.get(this);
    if (begin) pending = undefined;
    const emit = event => {
      mark(event, label ?? 'unlabelled');
      if (label === 'match') measure?.(event);
    };
    if (begin && retry) emit('retry');
    if (begin) emit('attempt');
    if (commit) emit('commit start');
    let result;
    try { result = exec.call(this, sql); }
    catch (error) {
      if ((error.errcode & 255) === 5) {
        emit('busy');
        retry = true;
      }
      throw error;
    }
    if (begin) {
      active.set(this, label);
      retry = false;
      emit('acquired');
      if (label === 'match' && hold) {
        emit('pause');
        process.send('holding');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, hold);
        emit('resume');
        hold = 0;
      }
    } else {
      if (commit) emit('commit end');
      emit('released');
      active.delete(this);
    }
    return result;
  };
}

function saver(db, account) {
  const tool = require('../lib/hub/mcp-tools').createTools(db, account, { connector: { stops: new Set() } })
    .get('spar_save_conversation');
  return (count = 1) => tool.run({ project: require('../lib/hub/store').chatsId, chat_id: randomUUID(),
    messages: Array.from({ length: count }, (_, i) => ({ id: String(i), role: 'user', content: 'Replay message ' + i })) });
}

async function save(run, mark) {
  const { recovery } = require('../lib/hub/mcp');
  const { busyError } = require('../lib/hub/mcp-errors');
  // Match the MCP recovery window and backoff without starting a connector.
  let deadline;
  for (let backoff = 100; ; backoff = Math.min(2000, backoff * 2)) {
    try { return run(); }
    catch (error) {
      deadline ??= Date.now() + recovery.busyWindow;
      if (!busyError(error)) throw error;
      if (Date.now() >= deadline) return mark('gave up');
      mark('backoff start');
      await delay(Math.min(backoff, deadline - Date.now()));
      mark('backoff end');
    }
  }
}

function capture(db, account) {
  const dir = path.join(os.homedir(), 'sessions', '2026', '11', '01');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-2026-11-01T12-00-00-' + randomUUID() + '.jsonl');
  const timestamp = new Date().toISOString();
  const events = [{ type: 'session_meta', payload: { id: randomUUID(), cwd: os.homedir() } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Replay' }] } }];
  fs.writeFileSync(file, events.map(event => JSON.stringify({ timestamp, ...event }) + '\n').join(''));
  const result = require('../lib/hub/capture').captureCodex(db, account, { 'config-dir': os.homedir() });
  if (result.counts.message !== 1) throw Error();
}

const waits = new Set(['shared folder unavailable', 'publish unavailable', 'file unavailable',
  'journal downloading', 'local history changed', 'hub busy']);

class ReplayWait extends Error {
  constructor(waiting, code) {
    super();
    this.waiting = waits.has(waiting) || waiting === 'nothing applied yet' ? waiting : 'other';
    this.code = safeCode(code);
  }
  reason() {
    return this.code ? this.waiting + ' ' + this.code : this.waiting;
  }
}

// Retry only sync's returned waits. An exception opening the hub or checking
// its ACL is a failure in spar too, even when the code happens to be EPERM.
async function syncReplay(tick, site, mark, retries, deadline = Infinity) {
  for (let attempt = 0; ; attempt++) {
    const state = await tick();
    const failed = state.peers.find(peer => peer.failures);
    if (failed) throw Object.assign(Error(), { code: failed.last_error?.code });
    const peer = state.peers.find(peer => peer.waiting);
    const waiting = state.waiting || peer?.waiting;
    const missing = site === 'receive' && !state.peers.some(peer => peer.last_apply);
    // A directory read can be deferred without a peer record. The first
    // publish deliberately stops after a page, even with more pages queued.
    const empty = missing && !waiting && !state.peers.length;
    const retry = waits.has(waiting) || empty;
    if (!retry && state.last_publish && !missing && !peer &&
        (!waiting || waiting === 'time budget reached')) return;
    const code = (state.waiting ? state : peer ?? state).last_error?.code;
    const wait = new ReplayWait(empty ? 'nothing applied yet' : waiting, code);
    const pause = 25 * (attempt + 1);
    if (!retry || attempt === 4 || Date.now() + pause >= deadline) throw wait;
    const reasons = retries[site] ??= {};
    const reason = wait.reason();
    reasons[reason] = (reasons[reason] ?? 0) + 1;
    mark('waiting');
    await delay(pause);
    mark('resumed');
  }
}

const sparCodes = Object.freeze([
  'SPAR_HUB_NEWER', 'SPAR_INSTALL_CHANGED', 'SPAR_PRIVATE_ACL', 'SPAR_STOPPED', 'SPAR_SYNC_APPLY', 'SPAR_SYNC_AUTH',
  'SPAR_SYNC_JOURNAL', 'SPAR_SYNC_JSON', 'SPAR_SYNC_MISSING', 'SPAR_SYNC_STALE_CURSOR', 'SPAR_SYNC_TIME'
]);
const safeCodes = new Set([
  ...Object.keys(os.constants.errno), ...sparCodes,
  'ERR_ACCESS_DENIED', 'ERR_FS_EISDIR', 'ERR_FS_FILE_TOO_LARGE', 'ERR_STRING_TOO_LONG',
  'ERR_CRYPTO_HASH_UPDATE_FAILED', 'ERR_CRYPTO_INVALID_STATE', 'ERR_CRYPTO_UNKNOWN_CIPHER',
  'ERR_OPERATION_FAILED', 'ERR_IPC_CHANNEL_CLOSED',
  // Hub store and sync, plus node:sqlite query, binding and connection errors.
  'ERR_UNKNOWN_BUILTIN_MODULE', 'SQLITE_BUSY', 'ERR_SQLITE_ERROR',
  'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_VALUE', 'ERR_INVALID_STATE', 'ERR_OUT_OF_RANGE'
]);

function safeCode(code) {
  if (code == null) return undefined;
  return safeCodes.has(code) ? code : 'other';
}

// ERR_SQLITE_ERROR says nothing by itself. SQLite's result code and its fixed text for that code name the
// cause, and hold no path or data. The error's message is never shown.
function sqliteReason({ errcode, errstr }) {
  return Number.isInteger(errcode) && typeof errstr === 'string' && /^[a-z0-9 /,'-]{1,60}$/i.test(errstr)
    ? `SQLite ${errcode} ${errstr}` : undefined;
}

// The Windows ACL check names its failed step in fixed words. Anything else is dropped whole.
const errorNames = [...Object.keys(os.constants.errno), 'UNKNOWN', 'other'].join('|');
const signalNames = Object.keys(os.constants.signals).join('|');
const aclWords = new RegExp('^(?:' + [
  `(?:whoami|icacls|powershell)\\.exe (?:error (?:${errorNames})|exit (?:\\d+|${signalNames})|stderr)`,
  '(?:whoami|icacls)\\.exe output', `storage (?:${errorNames})`, 'no SystemRoot', 'other account has access',
  'current user has no access', 'changed during the check', 'file replaced'
].join('|') + ')$');

function aclReason({ code, aclReason: reason }) {
  return code === 'SPAR_PRIVATE_ACL' && typeof reason === 'string' && aclWords.test(reason) ? reason : undefined;
}

// An error without a code is named by its type and the first line of spar's own code
// in its stack. Only the names of files that exist in this copy get through, never the message.
function safePlace(error) {
  const root = path.join(__dirname, '..');
  for (const line of String(error?.stack).split('\n')) {
    const [, file, row] = /^\s+at (?:.*\()?(.+\.js):(\d+):\d+\)?$/.exec(line) ?? [];
    if (!file || !path.isAbsolute(file) || !inside(root, file) || !fs.existsSync(file)) continue;
    const type = [TypeError, RangeError, ReferenceError, SyntaxError].find(kind => error instanceof kind) ?? Error;
    return `${type.name} at ${path.relative(root, file).split(path.sep).join('/')}:${row}`;
  }
  return undefined;
}

async function worker({ site, hold, account, reader, key, saves }) {
  const store = require('../lib/hub/store');
  const rows = [];
  const mark = (event, name = site) => rows.push({ time: Number(process.hrtime.bigint()) / 1e6, pid: process.pid, site: name, event });
  const imports = [], retries = {};
  instrument(hold, mark, site === 'match' ? imports : null);
  const db = ['publish', 'receive'].includes(site) ? null :
    store.openHub(undefined, { recover: false, busyTimeout: site === 'save' ? 250 : 5000 });
  let run;
  rows.length = 0;
  process.send('ready');
  const signals = require('node:events').on(process, 'message');
  await signals.next();
  try {
    if (site === 'save') {
      let scheduled = 1;
      for (let i = 0; i < saves; i++) {
        if (i === scheduled) scheduled = (await signals.next()).value[0];
        mark('save start');
        try { await save(run ??= saver(db, account), mark); }
        finally { mark('save end'); }
      }
    } else if (site === 'capture') capture(db, reader);
    else if (site === 'match') {
      const { startMatch, saveMatch } = require('../lib/hub/matches');
      let record, previous;
      for (const action of workload) {
        if (action === 'start' || action === 'finished') {
          record = startMatch({ players: ['claude'], files: [], models: {}, efforts: {} }, 'Replay', false);
          previous = 0;
        }
        if (action !== 'repeat') {
          const turn = record.turns.length + 1;
          record.turns.push({ turn, sequence: turn, side: 'left', attempts: [
            { prompt: 'Replay', reply: 'Recorded', started_at: record.started_at, ended_at: store.now() }
          ] });
        }
        if (action === 'finish' || action === 'finished') {
          record.status = 'finished';
          record.ended_at = store.now();
        }
        // This fixture only appends complete prompt/reply pairs.
        const messages = record.turns.reduce((sum, turn) => sum + turn.attempts.length * 2, 0);
        saveMatch(db, record);
        const sample = imports.at(-1);
        sample.finished = record.status === 'finished';
        sample.changed = messages - previous;
        sample.kind = !previous ? 'new' : sample.changed ? 'longer' : 'unchanged';
        previous = messages;
        process.send('imported');
      }
    } else {
      if (site === 'receive') mark('steady', 'publish');
      // A tick always processes one page before checking its deadline.
      const deadline = site === 'publish' ? 0 : Date.now() + 60000;
      await syncReplay(() => require('../lib/hub/sync').workerTick(process.env.SPAR_HUB_DIR,
        { keystore: { get: () => Buffer.from(key, 'hex') }, traceWaitCodes: true, deadline }), site, mark, retries, deadline || Infinity);
    }
  } catch (error) {
    if (!['capture', 'match'].includes(site) || !require('../lib/hub/mcp-errors').busyError(error)) throw error;
    mark('gave up');
  } finally {
    db?.close();
    process.send({ rows, imports, retries });
  }
}

const activeWorkers = new Set();
let interrupted;
function interrupt(signal) {
  interrupted ??= signal;
  for (const child of activeWorkers) child.kill('SIGKILL');
}

async function wave(sites, options, rows) {
  // Queue save calls in proportion to imports, even while a previous call is retrying.
  const total = rounds * sites.filter(site => site === 'match').length;
  let completed = 0, scheduled = 1;
  const children = sites.map((site, index) => {
    const child = fork(__filename, ['--worker'], { silent: true, execArgv: process.execArgv.filter(a => a === '--experimental-sqlite') });
    activeWorkers.add(child);
    child.once('close', () => activeWorkers.delete(child));
    child.stdout.resume();
    child.stderr.resume();
    let answered = false, failure, waiting, place, sqlite, acl;
    const done = once(child, 'close').then(([code, signal]) => {
      if (code !== 0 || !answered || failure || waiting) {
        if (waiting) throw Object.assign(new ReplayWait(waiting, failure), { worker: site });
        throw Object.assign(Error(), { worker: site, code: failure, place, sqlite, acl, exit: code, signal });
      }
    });
    const ready = once(child, 'message').then(([value]) => {
      if (value !== 'ready') {
        throw Object.assign(Error(), { worker: site, code: value.failure, place: value.place, sqlite: value.sqlite, acl: value.acl });
      }
    });
    let completedHere = 0;
    function advance(count) {
      completed += count;
      const due = Math.min(options.saves, 1 + Math.floor(completed * options.saves / total));
      if (due <= scheduled) return;
      scheduled = due;
      const saver = children.find(c => c.site === 'save').child;
      if (!interrupted && saver.connected) saver.send(due);
    }
    child.on('message', value => {
      if (value.waiting) waiting = value.waiting;
      if (value.failure) failure = value.failure;
      if (value.place) place = value.place;
      if (value.sqlite) sqlite = value.sqlite;
      if (value.acl) acl = value.acl;
      if (value.rows) {
        answered = true;
        Object.assign(options.retries, value.retries);
        for (const row of value.rows) rows.push(row);
        options.imports.push(...value.imports);
      }
      if (value === 'imported') {
        completedHere++;
        advance(1);
      }
    });
    // A failed writer must not strand the saver or truncate a timeout.
    if (site === 'match') child.once('close', () => advance(rounds - completedHere));
    const sync = site === 'publish' || site === 'receive';
    child.send({ site, saves: options.saves, account: options.account, reader: options.reader,
      hold: site === 'match' && index === 0 ? options.hold : 0, key: sync ? options.key : undefined });
    return { child, done, ready, site };
  });
  try {
    await Promise.all(children.map(({ ready, done }) => Promise.race([ready, done.then(() => { throw Error(); })])));
    if (interrupted) throw Error();
    const holder = options.hold && children.find(c => c.site === 'match');
    if (holder) {
      holder.child.send('start');
      const [signal] = await Promise.race([once(holder.child, 'message'), holder.done]);
      if (signal !== 'holding') await holder.done;
      if (interrupted || signal !== 'holding') throw Error();
    }
    for (const c of children) if (c !== holder) c.child.send('start');
    const results = await Promise.allSettled(children.map(c => c.done));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    if (interrupted) throw Error();
  } finally {
    for (const { child } of children) if (child.exitCode === null) child.kill();
    await Promise.allSettled(children.map(c => c.done));
  }
}

let step = 'copy';
async function replay(root, size, hold, matches, saves) {
  const store = require('../lib/hub/store');
  const sync = require('../lib/hub/sync');
  const runs = require('../lib/hub/runs');
  const db = store.openHub(undefined, { recover: false });
  const journal = path.join(root, 'journal');
  fs.mkdirSync(journal);
  const keys = new Map();
  const keystore = { put: ({ device }, key) => keys.set(device, key), get: ({ device }) => keys.get(device) };
  const account = { provider: 'chatgpt', label: randomUUID() };
  const reader = { provider: 'codex', label: randomUUID() };
  let group, key, searchIndex;
  try {
    db.exec('DELETE FROM sync_config; DROP TABLE IF EXISTS sync_settings; DELETE FROM sync_outbox');
    sync.configure(db, journal, { keystore });
    group = sync.config(db).group_id;
    key = keystore.get(sync.config(db)).toString('hex');
    runs.initialize(db);
    runs.chatsProject(db);
    account.id = store.addAccount(db, account.provider, account.label);
    reader.id = store.addAccount(db, reader.provider, reader.label);
    store.grant(db, reader.id, null);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account.id, store.chatsId, runs.historyScope);
    const seed = saver(db, account);
    for (let left = size; left > 0; left -= 25) seed(Math.min(left, 25));
    searchIndex = compareSearchIndex(db);
  } finally { db.close(); }
  const rows = [], imports = [], peerOverruns = [], retries = {};
  try {
    const options = { account, reader, key, imports, saves, retries };
    step = 'publish';
    await wave(['publish'], options, rows);
    // After the first page use the normal outbox path on the scratch hub only.
    const local = store.openHub(undefined, { recover: false });
    try {
      if (sync.config(local).seq !== 1) throw Error();
      local.exec("DELETE FROM sync_settings WHERE key = 'snapshot'");
      store.addProject(local, randomUUID());
    } finally { local.close(); }
    step = 'peer';
    const peer = store.openHub(path.join(root, 'peer'));
    try {
      sync.configure(peer, journal, { keystore, group, key: Buffer.from(key, 'hex') });
      store.addProject(peer, randomUUID());
      const trace = { traceWaitCodes: true, onOverrun: ms => peerOverruns.push(ms) };
      await syncReplay(() => sync.syncIfEnabled(peer, keystore, trace), 'peer', event => {
        rows.push({ time: Number(process.hrtime.bigint()) / 1e6, pid: process.pid, site: 'peer', event });
      }, retries);
    } finally { peer.close(); }
    step = 'wave';
    await wave([...Array(matches).fill('match'), 'save', 'capture', 'receive'], { ...options, hold }, rows);
    step = 'check';
    const check = store.openHubReadOnly();
    try {
      if (sync.config(check).seq < 2) throw Error();
    } finally { check.close(); }
  } finally {
    rows.sort((a, b) => a.time - b.time);
    for (const row of rows) console.log(JSON.stringify(row));
    printReport({ ...summary(rows, imports), searchIndex, peerOverruns, retries });
  }
}

async function main() {
  const { values } = require('node:util').parseArgs({ options: {
    help: { type: 'boolean', short: 'h' },
    matches: { type: 'string' }, saves: { type: 'string' },
    hub: { type: 'string' }, size: { type: 'string' }, 'hold-ms': { type: 'string' }
  } });
  if (values.help) {
    console.log(`node scripts/lock-trace.js [--hub stopped-copy | --size messages]
                           [--hold-ms n] [--matches n] [--saves n]
Use only a stopped local hub copy without links. Writer detection is best effort.
On Windows, a copy that any program still has open is refused.
Missing tools, permissions or a writer starting after the check can hide writes.
SIGKILL can leave a private copy in the scratch directory printed at startup.
On Windows, taskkill or kill() can also leave a private copy.
Use Ctrl-C or Ctrl-Break in a Windows console to allow cleanup.`);
    return;
  }
  const size = Number(values.size ?? (values.hub ? 0 : 100));
  const hold = Number(values['hold-ms'] ?? 0);
  if (![size, hold].every(n => Number.isSafeInteger(n) && n >= 0) || (values.hub !== undefined && values.size !== undefined)) throw Error();
  const matches = Number(values.matches ?? 1);
  const saves = Number(values.saves ?? 1);
  if (![matches, saves].every(n => Number.isSafeInteger(n) && n > 0) || matches > 12) throw Error();
  const check = liveGuard();
  const signals = process.platform === 'win32' ? ['SIGINT', 'SIGBREAK'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, interrupt);
  const root = fs.mkdtempSync(path.join(checkPath(os.tmpdir(), check), 'spar-lock-'));
  try {
    console.error('Scratch directory: ' + root);
    const hub = path.join(root, 'hub');
    if (values.hub !== undefined) copyHub(values.hub, hub, check);
    step = 'setup';
    // Keep native home lookup and the environment inherited by fork in sync.
    for (const name of Object.keys(process.env)) {
      if (process.platform !== 'win32' || name.toLowerCase() !== 'systemroot') delete process.env[name];
    }
    Object.assign(process.env, { HOME: root, USERPROFILE: root, SPAR_HUB_DIR: hub, TMPDIR: root, TEMP: root, TMP: root });
    if (path.relative(fs.realpathSync.native(os.homedir()), root)) throw Error();
    await replay(root, size, hold, matches, saves);
  } finally {
    await Promise.all([...activeWorkers].map(child => new Promise(resolve => {
      child.once('close', resolve);
      child.kill('SIGKILL');
    })));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (require.main === module) {
  if (process.send && process.argv[2] === '--worker') process.once('message', options => {
    worker(options).catch(error => {
      process.exitCode = 1;
      const failure = safeCode(error.code);
      process.send({ failure, place: failure ? undefined : safePlace(error), sqlite: sqliteReason(error), acl: aclReason(error),
        waiting: error instanceof ReplayWait ? error.waiting : undefined });
    }).finally(() => process.disconnect());
  });
  else main().catch(error => {
    if (interrupted) return;
    const code = safeCode(error.code) ?? error.place ?? (Number.isInteger(error.exit) ? error.exit : undefined) ??
      error.signal ?? safePlace(error) ?? 'unknown';
    const sqlite = error.sqlite ?? sqliteReason(error);
    const acl = error.acl ?? aclReason(error);
    const detail = error instanceof ReplayWait ? ', ' + error.reason() :
      ' ' + code + (sqlite ? ', ' + sqlite : '') + (acl ? ', ' + acl : '');
    console.error(`Replay refused or failed (${error.worker ? 'worker ' + error.worker : step}${detail}). Use a stopped local hub copy without links or --size <messages>.`);
    process.exitCode = 1;
  }).finally(() => {
    if (interrupted) process.exitCode = 128 + os.constants.signals[interrupted];
  });
}

module.exports = { aclReason, inside, instrument, sparCodes, summary };

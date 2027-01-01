'use strict';

// Remote history reads and searches run in a child process with its own read-only connection, so a slow
// search blocks nothing and can be stopped. A worker thread cannot be: ending it waits for the SQLite
// statement to finish. See "Searches run apart" in docs/DESIGN.md.

const { fork } = require('node:child_process');
const path = require('node:path');

// Tests shorten the limit and load a slowing hook into the child.
const settings = { ms: 10_000, readMs: 25_000, execArgv: [], execPath: process.execPath };
// A search can be narrowed, a chat cannot: resuming one of 20,000 messages took 15 seconds on a real store.
const isSearch = name => /^spar_search_/.test(name);
const limitFor = name => isSearch(name) ? settings.ms : settings.readMs;
const timedOut = 'Search timed out; narrow your search.';
const readTimedOut = 'The read timed out.';
const timeoutFor = name => isSearch(name) ? timedOut : readTimedOut;
const tooLarge = 'Too many rows to verify. Ask for a smaller page.';
const busy = 'Another search is still running. Try again in a moment.';
const changed = 'Access changed while searching. Search again.';
const stopped = 'The read stopped before it answered. Try again.';
const messages = new Set([timedOut, readTimedOut, tooLarge, busy, changed, stopped]);

// One search runs at a time in each server process (recall briefs too). Up to seven more wait, because
// eight runs may start in the same second, each inside its own limit counted from arrival. Any further
// one is refused at once.
const searches = { limit: 1, running: new Set(), waiting: [] };
const reads = { limit: 2, running: new Set(), waiting: [] };
process.on('exit', () => {
  for (const pool of [searches, reads]) for (const slot of pool.running) slot.child?.kill('SIGKILL');
});

function advance(pool) {
  const { running, waiting } = pool;
  while (running.size < pool.limit && waiting.length) {
    // Fill a client's first slot before giving another client a second.
    const active = new Set(Array.from(running, slot => slot.accountId));
    const next = waiting.findIndex(turn => !active.has(turn.accountId));
    waiting.splice(Math.max(0, next), 1)[0]();
  }
}

// What this connection adds on top of the hub file: the temp tables and views that narrow what it
// sees (a private bridge's selection, a recall server's one project). The child gets the same ones.
function narrowing(db) {
  return db.prepare(`SELECT type, name, sql FROM sqlite_temp_schema WHERE type IN ('table', 'view')
    ORDER BY type = 'view'`).all().map(({ type, name, sql }) => ({
    sql: sql.replace(/^CREATE /i, 'CREATE TEMP '), name,
    rows: type === 'table' ? db.prepare(`SELECT * FROM temp."${name}"`).all() : []
  }));
}

// Admission comes first: a refused search reads and copies nothing.
// deadline: a caller whose limit began earlier passes its own (performance.now() time). Preparing here
// reads synchronously and cannot be interrupted; the limit counts it and stops what would follow.
function apart(db, job, { signal, deadline = performance.now() + settings.ms } = {}) {
  const timeout = job.kind === 'read' ? timeoutFor(job.name) : timedOut;
  if (signal?.aborted) return Promise.reject(new Error(timeout));
  const pool = job.kind === 'read' ? reads : searches;
  const { running, waiting } = pool;
  if (running.size < pool.limit) return run(pool, db, job, deadline, signal, timeout);
  if (pool === searches && waiting.length >= 7) return Promise.reject(new Error(busy));
  return new Promise((resolve, reject) => {
    const clear = () => { clearTimeout(timer); signal?.removeEventListener('abort', stop); };
    const leave = message => { waiting.splice(waiting.indexOf(turn), 1); clear(); reject(new Error(message)); };
    const stop = () => leave(timeout);
    const turn = () => {
      clear();
      if (performance.now() >= deadline) reject(new Error(busy));
      else resolve(run(pool, db, job, deadline, signal, timeout));
    };
    // One that never ran is told that spar was busy.
    const timer = setTimeout(leave, Math.max(0, deadline - performance.now()), busy);
    signal?.addEventListener('abort', stop, { once: true });
    turn.accountId = job.accountId;
    waiting.push(turn);
  });
}

// Takes the free slot at once. Only its owner frees it, however many times a child reports its end.
function run(pool, db, job, deadline, signal, timeout) {
  const slot = { child: null, accountId: job.accountId };
  pool.running.add(slot);
  const free = () => {
    if (pool.running.delete(slot)) advance(pool);
  };
  return new Promise((resolve, reject) => {
    if (job.bridge && performance.now() >= deadline) throw new Error(busy);
    const file = db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get().file;
    if (!file) throw new Error('A search apart needs a hub file.');
    const temp = narrowing(db);
    if (performance.now() >= deadline) throw new Error(job.bridge ? busy : timeout);
    const flags = process.execArgv.filter(arg => arg === '--experimental-sqlite');
    const child = slot.child = fork(__filename, [], { execPath: settings.execPath,
      execArgv: [...flags, '--no-warnings', ...settings.execArgv],
      stdio: ['ignore', 'ignore', job.bridge ? 'ignore' : 'inherit', 'ipc'], serialization: 'advanced', windowsHide: true });
    let answer, ended = false;
    let expired = false;
    const kill = () => { expired = true; child.kill('SIGKILL'); };
    // What preparing and starting took already counts.
    const left = Math.max(0, deadline - performance.now());
    const timer = setTimeout(kill, left);
    signal?.addEventListener('abort', kill, { once: true });
    // Settled only once the process is gone, so its memory and file handles are free by then.
    const end = () => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      // An answer that comes late is refused.
      if (expired || performance.now() >= deadline || signal?.aborted) reject(new Error(timeout));
      else if (job.bridge && (!answer || child.exitCode !== 0)) reject(new Error(stopped));
      else if (answer?.error) reject(Object.assign(new Error(answer.error.message), answer.error, {
        expose: !job.bridge || answer.error.expose === true, sparRetrySafe: true
      }));
      else if (answer) resolve(answer.result);
      else reject(new Error('The search stopped before it answered.'));
      // Only after this answer is out: preparing the next one must not make it late.
      setImmediate(free);
    };
    child.once('message', message => { answer = message; });
    child.once('close', end);
    child.once('error', () => { if (child.pid === undefined) end(); });
    child.send({ file, temp, job, ms: left }, () => {});
  }).catch(error => { setImmediate(free); throw error; });
}

function answerJob(spec) {
  const { openHubReadOnly, transaction } = require('./store');
  // The parent already holds this file open, also when it is the synthetic remote hub.
  const db = openHubReadOnly(path.dirname(spec.file), { synthetic: true });
  try {
    db.exec('PRAGMA query_only = OFF; PRAGMA temp_store = MEMORY');
    for (const { sql, name, rows } of spec.temp) {
      db.exec(sql);
      for (const row of rows) {
        const values = Object.values(row);
        db.prepare(`INSERT INTO temp."${name}" VALUES (${values.map(() => '?').join(', ')})`).run(...values);
      }
    }
    db.exec('PRAGMA query_only = ON');
    const { job } = spec;
    if (job.kind === 'brief') return transaction(db, () => require('./recall').brief(db, ...job.args), true);
    if (job.kind === 'hits') {
      const search = require('./search')[job.name];
      const rows = transaction(db, () => search(db, job.accountId, job.query, job.options), true);
      return { rows, more: rows.more };
    }
    const account = db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(job.accountId);
    if (job.bridge) {
      const { runsOnly, connector, allowGlobalHistory, notices } = job.bridge;
      const validation = require('../remote/read-check');
      const evidence = validation.evidence(db, account.id);
      let check;
      const tools = require('./mcp-tools').createTools(db, account, {
        readCheck: { ...evidence, capture(name, result) {
          check = validation.capture(db, account.id, name, result, evidence.extra, job.bridge);
        } },
        remote: true, runsOnly, connector: connector ? {} : undefined, allowGlobalHistory,
        syncNotices: notices ? require('../websync-status').websyncNotices : undefined
      });
      const result = tools.get(job.name).run(job.args);
      return { result, check };
    }
    // A recall server masks with its match's fingerprints too.
    const redact = job.redactFile === undefined ? undefined : require('./recall').recallRedactor(job.redactFile);
    const tools = require('./mcp-tools').createTools(db, account, { remote: job.remote, excludePlans: job.excludePlans, redact });
    return tools.get(job.name).run(job.args);
  } finally { db.close(); }
}

if (require.main === module) {
  process.once('message', spec => {
    // A blocked statement cannot notice that the parent died, so another thread ends this process.
    const { Worker } = require('node:worker_threads');
    new Worker(`setTimeout(() => process.kill(process.pid, 'SIGKILL'), ${Number(spec.ms) + 2000})`, { eval: true }).unref();
    let message;
    try { message = { result: answerJob(spec) }; }
    catch (error) {
      message = { error: { message: String(error?.message), code: error?.code, errcode: error?.errcode, expose: error?.expose } };
    }
    process.send(message, () => process.disconnect());
  });
}

module.exports = { apart, settings, isSearch, limitFor, timeoutFor, readTimedOut, tooLarge, messages, timedOut, busy, changed };

'use strict';

// History and memory searches run in a child process with its own read-only connection, so a slow
// search blocks nothing and can be stopped. A worker thread cannot be: ending it waits for the SQLite
// statement to finish. See "Searches run apart" in docs/DESIGN.md.

const { fork } = require('node:child_process');
const path = require('node:path');

// Tests shorten the limit and load a slowing hook into the child.
const settings = { ms: 10_000, execArgv: [] };
const timedOut = 'Search timed out; narrow your search.';
const busy = 'Another search is still running. Try again in a moment.';
const changed = 'Access changed while searching. Search again.';
const messages = new Set([timedOut, busy, changed]);

// One search at a time in each server process. Recall before a run waits its turn, within its limit.
let running = null;
process.on('exit', () => running?.child.kill('SIGKILL'));

// What this connection adds on top of the hub file: the temp tables and views that narrow what it
// sees (a private bridge's selection, a recall server's one project). The child gets the same ones.
function narrowing(db) {
  return db.prepare(`SELECT type, name, sql FROM sqlite_temp_schema WHERE type IN ('table', 'view')
    ORDER BY type = 'view'`).all().map(({ type, name, sql }) => ({
    sql: sql.replace(/^CREATE /i, 'CREATE TEMP '), name,
    rows: type === 'table' ? db.prepare(`SELECT * FROM temp."${name}"`).all() : []
  }));
}

function apart(db, job, { signal, wait = false } = {}) {
  const file = db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get().file;
  const spec = { file, temp: narrowing(db), job, ms: settings.ms };
  const deadline = Date.now() + settings.ms;
  const start = () => new Promise((resolve, reject) => {
    const left = deadline - Date.now();
    if (signal?.aborted || left <= 0) return reject(new Error(timedOut));
    const flags = process.execArgv.filter(arg => arg === '--experimental-sqlite');
    const child = fork(__filename, [], { execArgv: [...flags, '--no-warnings', ...settings.execArgv],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced', windowsHide: true });
    let answer;
    const kill = () => child.kill('SIGKILL');
    const timer = setTimeout(kill, left);
    signal?.addEventListener('abort', kill, { once: true });
    let finished;
    running = { child, done: new Promise(done => { finished = done; }) };
    // Settled only once the process is gone, so its memory and file handles are free by then.
    const end = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      running = null;
      finished();
      if (answer?.error) reject(Object.assign(new Error(answer.error.message), answer.error, { expose: true, sparRetrySafe: true }));
      else if (answer) resolve(answer.result);
      else reject(new Error(Date.now() >= deadline || signal?.aborted ? timedOut : 'The search stopped before it answered.'));
    };
    child.once('message', message => { answer = message; });
    child.once('close', end);
    child.once('error', () => { if (child.pid === undefined) end(); });
    child.send(spec, () => {});
  });
  if (!running) return start();
  if (!wait) return Promise.reject(new Error(busy));
  const turn = async () => {
    while (running && Date.now() < deadline) {
      let timer;
      await Promise.race([running.done, new Promise(resolve => { timer = setTimeout(resolve, deadline - Date.now()); })]);
      clearTimeout(timer);
    }
    if (running) throw new Error(timedOut);
    return start();
  };
  return turn();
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
    const tools = require('./mcp-tools').createTools(db, account, { remote: job.remote, excludePlans: job.excludePlans });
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
      message = { error: { message: String(error?.message), code: error?.code, errcode: error?.errcode } };
    }
    process.send(message, () => process.disconnect());
  });
}

module.exports = { apart, settings, messages, timedOut, busy, changed };

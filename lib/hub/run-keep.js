'use strict';

// How long connector runs are kept (spar runs keep <days>|forever). The default is forever, and then
// nothing here writes to the hub. With a number of days, a clean-up removes connector runs that ended
// longer ago than that. It works in the background of spar mcp and spar remote, at most once a day.
//
// Each run goes in one short transaction, with a rest after it, and a busy hub always goes first. A
// clean-up that is cut off leaves whole runs only, and another process finishes it later.
// Nothing is cleaned up while history sync with another computer is set up (see syncRefusal).

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { openHub, transaction } = require('./store');
const { hasPendingMatch, hasEnded } = require('./matches');
const { removeConversation } = require('./owner');
const { tryWrite } = require('./run-leases');
const { sqliteError } = require('./mcp-errors');
const guards = require('./run-guards');

const day = 24 * 60 * 60 * 1000;
// first and check: when a chat server looks whether a clean-up is due. rest: after each removed run.
// busy and tries: a hub in use. abandoned: a clean-up with no progress for this long was cut off.
const timings = { first: 60_000, check: 60 * 60 * 1000, rest: 100, busy: 250, tries: 60, abandoned: 10 * 60 * 1000, grace: 1000 };
const keepKey = 'runs-keep:';
const cleanKey = 'runs-cleaned:';
const usage = 'Use spar runs keep <days> or spar runs keep forever. Days is a whole number from 1 to 99999.';

const tableExists = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));

function readSetting(db, prefix) {
  return db.prepare('SELECT key FROM connector_run_settings WHERE key GLOB ?').get(prefix + '*')?.key.slice(prefix.length);
}

// Call inside a write transaction.
function writeSetting(db, prefix, value) {
  db.prepare('DELETE FROM connector_run_settings WHERE key GLOB ?').run(prefix + '*');
  if (value !== null) db.prepare('INSERT INTO connector_run_settings VALUES (?)').run(prefix + value);
}

// 'forever' gives null, a number of days gives the number, and anything else is refused.
function parseKeep(value) {
  if (value === 'forever') return null;
  if (!/^[1-9]\d{0,4}$/.test(value ?? '')) throw new Error(usage);
  return Number(value);
}

function keepDays(db) {
  const value = readSetting(db, keepKey);
  return /^[1-9]\d{0,4}$/.test(value ?? '') ? Number(value) : null;
}

// Why no run may be cleaned up, or null. Another computer can hold a memory or checkpoint that names a run
// and has not arrived here yet, and removing the run would lose it. Sync that is only turned off counts too.
// A read that fails reaches the caller, which then removes nothing. Inside a write transaction the answer
// holds until that transaction ends, because setting up sync is a write too.
function syncRefusal(db) {
  return db.prepare('SELECT 1 FROM sync_config LIMIT 1').get()
    ? 'Old runs cannot be removed while history sync with another computer is set up, because a memory or checkpoint made there could be lost. ' +
      'Run spar hub sync leave on this computer first, or keep runs forever.'
    : null;
}

// days null is forever, which can always be chosen.
function setKeep(db, days) {
  transaction(db, () => {
    const refusal = days === null ? null : syncRefusal(db);
    if (refusal) throw new Error(refusal);
    writeSetting(db, keepKey, days);
  });
}

function lastClean(db) {
  try { return JSON.parse(readSetting(db, cleanKey) ?? 'null'); } catch { return null; }
}

// Runs that ended before this time are old. The loop and burst guards count recent starts, so a run
// they still look at stays even when the owner keeps runs for a shorter time.
function cutoff(db, days, time) {
  const set = guards.settings(db);
  const counted = Math.max(set['loop-minutes'], set['burst-minutes'], set['pause-minutes']) * 60_000;
  return new Date(time - Math.max(days * day, counted)).toISOString();
}

// IDs that may be old connector runs. ended() decides again for each one, right before it goes.
function candidates(db, before) {
  return db.prepare(`
    SELECT m.id FROM matches m WHERE json_extract(m.raw_json, '$.connector_account') IS NOT NULL
      AND json_extract(m.raw_json, '$.sync_origin') IS NULL
      AND coalesce(json_extract(m.raw_json, '$.ended_at'), json_extract(m.raw_json, '$.updated_at'),
        json_extract(m.raw_json, '$.started_at')) < ?
    UNION
    SELECT r.id FROM connector_runs r WHERE r.started < ? AND r.id NOT IN (
      SELECT id FROM matches UNION ALL SELECT json_extract(raw_json, '$.id') FROM matches
        WHERE json_extract(raw_json, '$.connector_account') IS NOT NULL AND json_extract(raw_json, '$.id') IS NOT NULL)
  `).all(before, before).map(row => row.id);
}

// A connector run of this hub that ended before the given time. Terminal matches have no connector
// account, and a copy from another computer has a sync origin.
function ended(db, id, before) {
  const match = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(id);
  if (!match) {
    // The owner deleted the record earlier. Only the plan is left.
    const started = db.prepare('SELECT started FROM connector_runs WHERE id = ?').get(id)?.started;
    return Boolean(started) && started < before;
  }
  const record = JSON.parse(match.raw_json);
  const time = record.ended_at ?? record.updated_at ?? record.started_at;
  return Boolean(record.connector_account) && !record.sync_origin && hasEnded(record) &&
    typeof time === 'string' && time < before;
}

// The ID of a run, and the ID of its plan when that differs. The record of a run holds the plan ID.
function runIds(db, id) {
  const plan = db.prepare(`SELECT r.id FROM matches m JOIN connector_runs r ON r.id = json_extract(m.raw_json, '$.id')
    WHERE m.id = ? AND NOT EXISTS (SELECT 1 FROM matches other WHERE other.id = r.id)`).get(id);
  return plan ? [id, plan.id] : [id];
}

// Each of these takes the run ID once and lists the IDs of the run's own records.
const segments = 'SELECT id FROM conversation_segments WHERE conversation_id = ?';
const messages = `SELECT id FROM messages WHERE segment_id IN (${segments})`;
const attachments = `SELECT id FROM attachments WHERE message_id IN (${messages})`;
const parts = { connector_runs: 'SELECT ? AS id', conversations: 'SELECT ? AS id', matches: 'SELECT ? AS id', conversation_segments: segments, messages, attachments };
// Tables that hold the run itself. A row in any other table that points to the run keeps the run.
const own = new Set(['matches', 'conversation_segments', 'messages', 'attachments', 'attachment_chunks',
  'artifact_sources', 'history_trust', 'history_revision', 'attachment_trust', 'local_only_messages']);
const quote = name => '"' + name.replaceAll('"', '""') + '"';

// Returns a check for one run: is a player on it, or does another record still point to it?
// Foreign keys are read from the schema, so a table added later counts too.
function linkCheck(db) {
  const queries = [
    'SELECT 1 FROM connector_run_leases WHERE run_id = ?',
    // Something other than the run was filed in its conversation.
    "SELECT 1 FROM conversation_segments WHERE conversation_id = ? AND imported_from IS NOT 'spar-match'",
    `SELECT 1 FROM messages WHERE segment_id IN (${segments}) AND native_id IS NOT NULL AND native_id NOT LIKE 'artifact:%'`
  ];
  // These tables record IDs without a foreign key.
  queries.push('SELECT 1 FROM history_release_log WHERE conversation_id = ?');
  if (tableExists(db, 'file_stage_jobs')) {
    queries.push(`SELECT 1 FROM file_stage_jobs WHERE message_id IN (${messages})`,
      `SELECT 1 FROM file_stage_jobs WHERE local_id IN (${attachments})`);
  }
  // Imported history keeps the IDs it was imported under.
  for (const [type, ids] of [['conversation', parts.conversations], ['segment', segments], ['message', messages], ['attachment', attachments]]) {
    queries.push(`SELECT 1 FROM import_keys WHERE type = '${type}' AND local_id IN (${ids})`);
  }
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*'").all();
  const keys = db.prepare('SELECT "from" AS col, "table" AS parent FROM pragma_foreign_key_list(?)');
  for (const { name } of tables) {
    if (own.has(name)) continue;
    for (const { col, parent } of keys.all(name)) {
      const ids = Object.hasOwn(parts, parent) ? parts[parent] : null;
      if (ids) queries.push(`SELECT 1 FROM ${quote(name)} WHERE ${quote(col)} IN (${ids})`);
    }
  }
  const linked = queries.map(sql => db.prepare(sql + ' LIMIT 1'));
  const lists = [parts.conversations, segments, messages, attachments].map(sql => db.prepare(sql));
  return (run, named) => runIds(db, run).some(id => linked.some(query => query.get(id)) ||
    lists.some(list => list.all(id).some(row => named.has(row.id))) || hasPendingMatch(db, id));
}

const uuid = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi;

// Every ID that a memory, a checkpoint or a waiting or running plan names in its text.
function namedIds(db) {
  const named = new Set();
  const texts = db.prepare(`
    SELECT content || ' ' || coalesce(source, '') AS text FROM memory_entries
    UNION ALL SELECT objective || ' ' || completed || ' ' || decisions || ' ' || facts || ' ' || open_issues || ' ' ||
      next_actions || ' ' || files || ' ' || source_refs FROM checkpoints
    UNION ALL SELECT plan FROM connector_runs WHERE started IS NULL OR id IN (SELECT run_id FROM connector_run_leases)
  `);
  for (const { text } of texts.iterate()) {
    for (const [id] of text.matchAll(uuid)) named.add(id.toLowerCase());
  }
  return named;
}

// What the setting would remove now, and how many old runs would stay because something points to them.
function countOld(db, days, time = Date.now()) {
  const before = cutoff(db, days, time);
  const linked = linkCheck(db);
  const named = namedIds(db);
  const count = { remove: 0, stay: 0 };
  for (const id of candidates(db, before)) {
    if (ended(db, id, before)) count[linked(id, named) ? 'stay' : 'remove']++;
  }
  return count;
}

function due(state, time) {
  if (!state) return true;
  if (state.done) return time - state.started >= day || time < state.started;
  return time - state.at >= timings.abandoned || time < state.at;
}

// Reads only, so a hub with nothing to clean is never locked.
function isDue(db, time = Date.now()) {
  return tableExists(db, 'connector_run_settings') && keepDays(db) !== null && due(lastClean(db), time) && !syncRefusal(db);
}

// Take today's clean-up for this process. An unfinished one is continued under its own start time.
function claim(db, time) {
  return transaction(db, () => {
    const days = keepDays(db);
    const state = lastClean(db);
    if (days === null || !due(state, time) || syncRefusal(db)) return null;
    const continued = state && !state.done && time >= state.started && time - state.started < day;
    const next = { by: randomUUID(), started: continued ? state.started : time, at: time, done: false };
    writeSetting(db, cleanKey, JSON.stringify(next));
    return { days, guards: guardSettings(db), before: cutoff(db, days, time), state: next };
  });
}

const guardSettings = db => JSON.stringify(guards.settings(db));
// Still this process's clean-up, with the settings its limit was worked out from?
const mine = (db, pass) => lastClean(db)?.by === pass.state.by && keepDays(db) === pass.days && guardSettings(db) === pass.guards;
// Changes when another connection saved something.
const dataVersion = db => db.prepare('PRAGMA data_version').get().data_version;

// Everything is checked before the write lock is taken. If another connection saved anything since
// then, nothing is removed and the caller tries again, so the lock is held for the removal only.
function removeRun(db, id, pass) {
  const seen = dataVersion(db);
  if (pass.seen !== seen) {
    pass.named = namedIds(db);
    pass.seen = seen;
  }
  if (!ended(db, id, pass.before) || pass.linked(id, pass.named)) return 'kept';
  return tryWrite(db, () => transaction(db, () => {
    if (dataVersion(db) !== seen) return 'again';
    // Checked again here: sync can be set up while a clean-up is under way.
    if (!mine(db, pass) || syncRefusal(db)) return 'stop';
    const ids = runIds(db, id);
    const copies = fileCopies(db, id);
    if (db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(id)) removeConversation(db, id);
    for (const plan of ids) db.prepare('DELETE FROM connector_runs WHERE id = ?').run(plan);
    // File copies are shared between runs. Only one that nothing else uses now goes with the run.
    for (const sha256 of copies) {
      db.prepare('DELETE FROM artifact_blobs WHERE sha256 = ? AND NOT EXISTS (SELECT 1 FROM artifact_sources WHERE sha256 = ?)')
        .run(sha256, sha256);
    }
    writeSetting(db, cleanKey, JSON.stringify({ ...pass.state, at: pass.clock() }));
    return 'removed';
  }));
}

// The file copies one run uses. Call before the run is removed.
function fileCopies(db, id) {
  if (!tableExists(db, 'artifact_sources')) return [];
  return db.prepare(`SELECT DISTINCT sha256 FROM artifact_sources WHERE message_id IN (${messages})`).all(id)
    .map(row => row.sha256);
}

// The write-ahead log still holds pages from before the removals. Move it into the hub file and empty it.
const emptyLog = db => tryWrite(db, () => db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy ? 'again' : 'done');

const isBusy = error => (error.errcode & 255) === 5;
const rest = (ms, signal) => delay(ms, undefined, { signal });

// Tries one step until the hub is free. A hub that stays busy ends this pass, and a later one goes on.
async function whenFree(work, signal) {
  for (let left = timings.tries; left > 0; left--) {
    signal?.throwIfAborted();
    let outcome = 'again';
    try { outcome = work(); }
    catch (error) { if (!isBusy(error)) throw error; }
    if (outcome !== 'again') return outcome;
    await rest(timings.busy, signal);
  }
  return 'stop';
}

// One clean-up on its own connection. Returns { removed, done }, or null when none is due.
async function cleanRuns(db, { signal, clock = Date.now } = {}) {
  const time = clock();
  if (!isDue(db, time)) return null;
  const claimed = await whenFree(() => tryWrite(db, () => claim(db, time)), signal);
  if (!claimed || claimed === 'stop') return null;
  const pass = { ...claimed, clock, linked: linkCheck(db) };
  let removed = 0;
  for (const id of candidates(db, pass.before)) {
    let outcome;
    try { outcome = await whenFree(() => removeRun(db, id, pass), signal); }
    catch (error) {
      // A refusal for one run keeps that run. A stop, a newer hub or a database error ends the pass.
      if (signal?.aborted || error.code === 'SPAR_HUB_NEWER' || sqliteError(error)) throw error;
      outcome = 'kept';
    }
    if (outcome === 'stop') return { removed, done: false };
    if (outcome === 'removed') removed++;
    await rest(outcome === 'removed' ? timings.rest : 0, signal);
  }
  if (await whenFree(() => emptyLog(db), signal) === 'stop') return { removed, done: false };
  const finish = () => tryWrite(db, () => transaction(db, () => {
    if (!mine(db, pass)) return 'stop';
    writeSetting(db, cleanKey, JSON.stringify({ ...pass.state, at: pass.clock(), done: true }));
    return 'done';
  }));
  return { removed, done: await whenFree(finish, signal) === 'done' };
}

// The background part of a chat server. current returns its hub connection, which is only read here:
// the clean-up opens its own. Returns a function that stops it and waits for the step under way.
function startCleaner(current) {
  const stopped = new AbortController();
  let running;
  async function clean() {
    const { file } = current().prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get();
    // SQLite scans are synchronous. Keep them off the thread that saves turns.
    // Opening a hub sets a private umask, which requires a separate process.
    const child = require('node:child_process').fork(__filename, [], {
      execArgv: process.execArgv.filter(arg => arg === '--experimental-sqlite'),
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true
    });
    let kill; const stop = () => { if (child.connected) child.disconnect(); kill ??= setTimeout(() => child.kill('SIGKILL'), timings.grace); };
    stopped.signal.addEventListener('abort', stop, { once: true });
    try {
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        // Not 'close': Node never sends it for a child that this process has disconnected.
        child.once('exit', resolve);
        child.send({ dir: path.dirname(file), timings }, error => { if (error) stop(); });
      });
    } finally { clearTimeout(kill); stopped.signal.removeEventListener('abort', stop); }
  }
  const look = () => {
    if (running || stopped.signal.aborted) return;
    try { if (!isDue(current())) return; }
    catch { return; } // the next look tries again
    // A clean-up that fails is continued by a later one. The chat never sees it.
    running = clean().catch(() => {}).finally(() => { running = undefined; });
  };
  const first = setTimeout(look, timings.first);
  const later = setInterval(look, timings.check);
  first.unref();
  later.unref();
  return async () => {
    clearTimeout(first);
    clearInterval(later);
    stopped.abort();
    await running;
  };
}

// For spar runs status and spar runs keep without a value.
function describe(db) {
  const days = keepDays(db);
  if (days === null) return 'Connector runs are kept forever.';
  if (syncRefusal(db)) {
    return `Connector runs are set to be kept for ${dayCount(days)} after they end. Nothing is cleaned up while history sync with another computer is set up.`;
  }
  const state = lastClean(db);
  const last = !state ? 'No clean-up has run yet.' : state.done ? `Last clean-up: ${new Date(state.started).toISOString()}.`
    : `A clean-up started at ${new Date(state.started).toISOString()} and is not finished.`;
  return `Connector runs are kept for ${dayCount(days)} after they end. ${last}`;
}

const dayCount = days => `${days} day${days === 1 ? '' : 's'}`;

function preview({ remove, stay }, days) {
  const one = remove === 1;
  return `${remove} connector run${one ? '' : 's'} that ended more than ${dayCount(days)} ago will be removed, with ${one ? 'its' : 'their'} plan, events and result.` +
    (stay ? ` ${stay} older ${stay === 1 ? 'run stays' : 'runs stay'}, because another record still points to ${stay === 1 ? 'it' : 'them'}.` : '');
}

// spar runs keep [<days>|forever] [--yes]. Only the owner's terminal or script gets here: there is no
// tool for it, and a terminal inside an AI session is refused.
async function keepCommand(args, output = console.log) {
  const { terminal, refuseAiSession } = require('./sync-pair');
  const { initialize } = require('./runs');
  const yes = args.includes('--yes');
  const values = args.filter(arg => arg !== '--yes');
  if (values.length > 1 || args.length - values.length > 1 || (yes && !values.length)) throw new Error(usage);
  const withHub = work => {
    const db = openHub();
    try {
      initialize(db);
      return work(db);
    } finally { db.close(); }
  };
  if (!values.length) {
    output(withHub(describe));
    return 0;
  }
  const days = parseKeep(values[0]);
  refuseAiSession('spar runs keep');
  if (days !== null) {
    if (!yes && (!process.stdin.isTTY || !process.stdout.isTTY)) {
      throw new Error('Run spar runs keep in a terminal or pass --yes.');
    }
    output(preview(withHub(db => {
      // Refused before anything is counted or asked.
      const refusal = syncRefusal(db);
      if (refusal) throw new Error(refusal);
      return countOld(db, days);
    }), days));
    if (!yes) {
      const io = terminal();
      try {
        const answer = await io.ask('Switch this on? [y/N] ');
        if (!/^y(?:es)?$/i.test(answer.trim())) {
          output('Nothing was changed.');
          return 0;
        }
      } finally { io.close(); }
    }
  }
  withHub(db => setKeep(db, days));
  output(days === null ? 'Connector runs are kept forever.'
    : `Connector runs are kept for ${dayCount(days)} after they end. Clean-up runs in the background while a chat app or spar remote is connected, at most once a day.`);
  return 0;
}

module.exports = { timings, parseKeep, keepDays, setKeep, lastClean, countOld, isDue, cleanRuns, startCleaner, describe, keepCommand };

if (require.main === module && process.connected) {
  const stopped = new AbortController();
  process.once('disconnect', () => stopped.abort());
  process.once('message', async options => {
    Object.assign(timings, options.timings);
    const db = openHub(options.dir, { busyTimeout: 0, recover: false });
    try { await cleanRuns(db, { signal: stopped.signal }); }
    finally {
      db.close();
      if (process.connected) process.disconnect();
    }
  });
}

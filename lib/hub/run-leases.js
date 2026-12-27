'use strict';

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const { writerAlive, saveMatch, matchDetails } = require('./matches');
const { soloCause } = require('../solo-result');

const limits = { runs: 4, cli: 1, budget: 3 };
const timings = { ttl: 90_000, heartbeat: 10_000, lost: 60_000, retry: 60_000,
  finalRetry: 15_000, finalWindow: 30 * 60_000, silent: 180_000, webSilent: 600_000, cancel: 5000,
  // Short write windows: the final save and lease release at the end of a run, and a run start.
  release: 2000, start: 5000,
  // How long a preview waits for another program to let go of Gemini.
  planWait: 20_000 };
const budgetKey = 'player:budget';
const legacyBudgetKey = 'player:promo';
const legacyMessage = 'A run from an older spar is active. Let it finish, then restart that chat app.';
const failure = (runFailure, message = runFailure) => Object.assign(new Error(message), { runFailure });

async function writeRetry(fn, total = timings.retry, signal) {
  const end = Date.now() + total;
  for (let backoff = 100; ; backoff = Math.min(backoff * 2, 2000)) {
    signal?.throwIfAborted();
    try { return fn(); }
    catch (error) {
      if ((error.errcode & 255) !== 5 && error.code !== 'SQLITE_BUSY') throw error;
      const remaining = end - Date.now();
      // The last busy error is kept as the cause, so spar mcp can log it and try the call again.
      if (remaining <= 0) throw Object.assign(failure('hub_write_failed'), { cause: error });
      await delay(Math.min(backoff, remaining), undefined, { signal });
    }
  }
}

// Runs fn at once, so a free hub answers synchronously. On SQLITE_BUSY it hands over to writeRetry
// and returns its promise.
function writeSoon(fn, total, signal) {
  signal?.throwIfAborted();
  try { return fn(); }
  catch (error) {
    if ((error.errcode & 255) !== 5 && error.code !== 'SQLITE_BUSY') throw error;
    return writeRetry(fn, total, signal);
  }
}

// Retryable writes yield between attempts. Leave the connection's wait in place for other tools.
function tryWrite(db, fn) {
  db.exec('PRAGMA busy_timeout = 0');
  try { return fn(); }
  finally { db.exec('PRAGMA busy_timeout = 250'); }
}

function legacySlot(db) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'connector_run_slot'").get()) {
    return db.prepare('SELECT id, writer FROM connector_run_slot WHERE slot = 1').get();
  }
}

function legacyLive(db) {
  const slot = legacySlot(db);
  return slot && writerAlive(JSON.parse(slot.writer)) ? slot : null;
}

// Called in the same transaction as schema creation and again before acquiring leases.
function migrateSlot(db) {
  const slot = legacySlot(db);
  if (slot && writerAlive(JSON.parse(slot.writer))) return false;
  if (slot) finishInterrupted(db, slot.id);
  db.exec('DROP TABLE IF EXISTS connector_run_slot');
  return true;
}

function playerKey(agent) {
  if (agent.unavailable) return null;
  if (agent.billing === 'api_budget') return budgetKey;
  const defaults = { claude: ['CLAUDE_CONFIG_DIR', '.claude'], codex: ['CODEX_HOME', '.codex'], agy: [null, path.join('.spar', 'gemini-home')],
    'cursor-agent': [null, path.join('.spar', 'grok-account')] };
  if (!Object.hasOwn(defaults, agent.bin)) return null;
  const [variable, dir] = defaults[agent.bin];
  let profile = realProfile(path.resolve(agent.configDir || (variable && process.env[variable]) || path.join(os.homedir(), dir)));
  if (process.platform === 'win32') profile = profile.toLowerCase();
  return `player:${agent.bin}:${profile}`;
}

// The real path of a profile folder. A folder that does not exist yet keys on its nearest existing
// ancestor's real path plus the missing part, so the key stays the same once the CLI creates it.
function realProfile(profile) {
  const missing = [];
  for (let dir = profile; ;) {
    try { return path.join(fs.realpathSync(dir), ...missing); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(dir);
      if (parent === dir) return profile;
      missing.unshift(path.basename(dir));
      dir = parent;
    }
  }
}

function live(lease) {
  return Boolean(lease && Date.now() - lease.heartbeat < timings.ttl && writerAlive(JSON.parse(lease.writer)));
}

function leases(db) {
  return db.prepare("SELECT * FROM connector_run_leases WHERE resource <> 'sync'").all();
}

function busy(rows, key) {
  if (!key) return null;
  const held = rows.filter(row => key === budgetKey ? row.resource === budgetKey || row.resource === legacyBudgetKey : row.resource === key);
  return held.length >= (key === budgetKey ? limits.budget : limits.cli) ? held[0] : null;
}

function busyMessage(name, lease) {
  const { label } = JSON.parse(lease.writer);
  return `Player ${name} is busy in run ${lease.run_id.slice(0, 8)} (chat ${label}). Try again when it ends, or name another player.`;
}

function interrupted(record, heartbeat) {
  if (record.status !== 'running') return record;
  record.ended_at = new Date(heartbeat ?? Date.parse(record.updated_at ?? record.started_at)).toISOString();
  for (const turn of record.turns) {
    for (const attempt of turn.attempts ?? []) if (!attempt.ended_at) attempt.ended_at = record.ended_at;
    // Fast turns also carry their own start, end and seconds.
    if (turn.started_at && !turn.ended_at) {
      turn.ended_at = record.ended_at;
      turn.seconds = Math.max(0, Math.round((Date.parse(record.ended_at) - Date.parse(turn.started_at)) / 100) / 10);
    }
  }
  record.status = 'interrupted';
  delete record.writer;
  record.outcome = { ended_reason: 'interrupted', stopped: true,
    completed_turns: record.turns.filter(turn => turn.repeat_of !== undefined ||
      turn.attempts?.some(attempt => attempt.reply !== undefined)).length };
  return record;
}

function finishInterrupted(db, runId, heartbeat, outputAt) {
  const match = db.prepare('SELECT raw_json FROM matches WHERE id = ?').get(runId);
  if (!match) return;
  const { status, revision } = JSON.parse(match.raw_json);
  if (status !== 'running') return;
  // This record is saved over the stored one, so it is read as the owner, also in a player process.
  const { total, has_more, next_offset, ...record } = matchDetails(db, match, -1, 0, false);
  record.revision = revision;
  if (outputAt != null) record.last_output_at = outputAt;
  const cancel = db.prepare('SELECT cancel FROM connector_runs WHERE id = ?').get(runId)?.cancel;
  saveMatch(db, interrupted(record, cancel > 1 ? cancel : heartbeat), true);
}

// Running connector records with no run lease row. The start transaction writes the record and its
// lease together, so such a record lost its owner (or the owner's final save is still pending; that
// save overwrites the interrupted record later).
function orphans(db) {
  const legacy = legacyLive(db)?.id;
  return db.prepare(`SELECT m.id FROM matches m WHERE json_extract(m.raw_json, '$.status') = 'running'
    AND json_extract(m.raw_json, '$.connector_account') IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM connector_run_leases l WHERE l.run_id = m.id AND l.resource = 'run')`).all()
    .map(row => row.id).filter(id => id !== legacy);
}

// Call inside a write transaction.
function reap(db, rows) {
  for (const lease of rows) {
    if (lease.resource !== 'run' || live(lease)) continue;
    finishInterrupted(db, lease.run_id, lease.heartbeat, lease.output_at);
    db.prepare("DELETE FROM connector_run_leases WHERE run_id = ? AND resource <> 'sync'").run(lease.run_id);
  }
  for (const id of orphans(db)) finishInterrupted(db, id);
}

// Read-only: whether reap has anything to do. Used by hub recovery before it takes the write lock.
function stale(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'connector_run_leases'").get()) return false;
  return leases(db).some(lease => lease.resource === 'run' && !live(lease)) || orphans(db).length > 0;
}

function watchAttempt(attempt, signal, saveProgress, runStoppedAt, onOutput) {
  let stoppedAt;
  const stop = () => { stoppedAt = Math.max(Date.parse(attempt.started_at), runStoppedAt?.() ?? Date.now()); };
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
  return {
    onOutput(message) {
      onOutput?.();
      if (stoppedAt !== undefined || message === undefined) return;
      if (message) attempt.thinking = message;
      else delete attempt.thinking;
      saveProgress?.();
    },
    onWait(name) {
      if (stoppedAt !== undefined) return;
      if (name) attempt.waiting_for = name;
      else delete attempt.waiting_for;
      saveProgress?.();
    },
    onSearch(active, started) {
      if (stoppedAt !== undefined) return;
      if (started) attempt.web_search = true;
      attempt.searching_web = active;
      saveProgress?.();
    },
    finish() {
      signal.removeEventListener('abort', stop);
      delete attempt.waiting_for;
      delete attempt.thinking;
      delete attempt.searching_web;
      attempt.ended_at = new Date(stoppedAt ?? Date.now()).toISOString();
    }
  };
}

async function playWatched(agent, options, onOutput) {
  if (agent.requestedModel) options = { ...options, model: agent.requestedModel };
  // The local adapter watches first byte and stream gaps separately, after the queue.
  // A generic silence timer would kill legitimate prefill as well as queued turns.
  if (agent.kind === 'local') return agent.play({ ...options, onOutput });
  if (!onOutput) return agent.play(options);
  const watchdog = new AbortController();
  const signal = AbortSignal.any([options.signal, watchdog.signal]);
  const expired = failure('no_output_timeout');
  let timer;
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(() => watchdog.abort(expired), options.web ? timings.webSilent : timings.silent);
    timer.unref();
  };
  reset();
  try {
    const reply = await agent.play({ ...options, signal, onOutput: () => { onOutput(); reset(); } });
    if (watchdog.signal.aborted) throw expired;
    return reply;
  } catch (error) {
    if (!watchdog.signal.aborted || error.lockdown) throw error;
    if (typeof error.cost === 'number') expired.cost = error.cost;
    // Alone, the text and a known limit or paid stop of the stopped turn still count.
    if (options.solo) {
      // A limit or paid stop is the cause, so the error stays the player's and does not name the silence.
      if (soloCause(error) === 'limit') throw error;
      if (error.partialText && !error.discardReply) expired.partialText = error.partialText;
    }
    throw expired;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { limits, timings, budgetKey, legacyMessage, legacyLive, migrateSlot, failure, writeRetry, writeSoon, tryWrite,
  playerKey, live, leases, busy, busyMessage, interrupted, reap, stale, playWatched, watchAttempt };

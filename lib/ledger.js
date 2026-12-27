'use strict';
// The unit ledger: hard caps in tokens, seconds, frames, requests and usd on a tree of budget scopes.
// A caller names a chain of scope IDs, root first; one reservation checks every scope in the chain and
// every unit each one caps, inside one BEGIN IMMEDIATE transaction, so a child can never spend past
// any ancestor and concurrent reservations can never pass a cap together.
// It lives in its own SQLite file (~/.spar/ledger/ledger.db), not the hub: hub sync never carries it, and
// a long hub write (history capture, backup) never blocks a budget check.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const { plainSqlite } = require('./hub/store');

const UNITS = Object.freeze(['tokens', 'seconds', 'frames', 'requests', 'usd']);
const UNIT_SET = new Set(UNITS);
// Scope IDs are opaque to spar: only equality and the parent links matter.
const SCOPE_ID = /^[A-Za-z0-9._:/@-]{1,128}$/;
const RUN_PREFIX = 'run:';
const MAX_CHAIN = 32;
const BUSY_MS = 5000;
// A held entry expires this long after the dispatch deadline: the teardown grace plus a margin.
const TEARDOWN_GRACE_MS = 30000;
const EXPIRY_MARGIN_MS = 60000;
const NO_END = Number.MAX_SAFE_INTEGER;
const GRANT_KINDS = new Set(['grant', 'required', 'default_remote', 'unscoped']);

class LedgerError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.ledger = true;
    Object.assign(this, details);
  }
}
const refuse = (code, message, details) => { throw new LedgerError(code, message, details); };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ledger_scopes (
  id TEXT PRIMARY KEY, parent TEXT REFERENCES ledger_scopes(id), created_ms INTEGER NOT NULL,
  until_ms INTEGER NOT NULL, frozen_ms INTEGER, frozen_reason TEXT, unfrozen_ms INTEGER, unfrozen_by TEXT,
  note TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS ledger_caps (
  scope TEXT NOT NULL REFERENCES ledger_scopes(id), unit TEXT NOT NULL, cap INTEGER NOT NULL,
  PRIMARY KEY (scope, unit)
);
CREATE TABLE IF NOT EXISTS ledger_entries (
  reservation_id TEXT NOT NULL, scope TEXT NOT NULL, unit TEXT NOT NULL, held INTEGER NOT NULL,
  spent INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('held', 'settled', 'expired', 'released')),
  expires_ms INTEGER NOT NULL, run_id TEXT, turn TEXT, attempt INTEGER, dispatch INTEGER, principal TEXT,
  created_ms INTEGER NOT NULL, settled_ms INTEGER, overrun INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (reservation_id, scope, unit)
);
CREATE INDEX IF NOT EXISTS ledger_entries_scope ON ledger_entries (scope, unit, state);
CREATE INDEX IF NOT EXISTS ledger_entries_held ON ledger_entries (state, expires_ms);
CREATE TABLE IF NOT EXISTS ledger_grants (
  connection TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('grant', 'required', 'default_remote', 'unscoped')),
  scope TEXT NOT NULL DEFAULT '', created_ms INTEGER NOT NULL, PRIMARY KEY (connection, kind, scope)
);
`;

function ledgerDir() {
  return process.env.SPAR_LEDGER_DIR || path.join(os.homedir(), '.spar', 'ledger');
}

// The folder holds spending records, so it must be private: owned by this user, mode 0700 (POSIX) or a
// private ACL (Windows), like the API key store.
function privateDir(dir) {
  let created = false;
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  try { fs.mkdirSync(dir, { mode: 0o700 }); created = true; }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new LedgerError('ledger_unavailable', `The budget ledger folder ${dir} must be a folder owned by you with mode 0700.`);
  }
  if (process.platform === 'win32') require('./players').privateWindowsAcl(dir, created);
}

function open(dir = ledgerDir()) {
  const DatabaseSync = plainSqlite();
  if (!DatabaseSync) throw new LedgerError('ledger_unavailable', 'The budget ledger requires Node 22.13 or later.');
  privateDir(dir);
  const file = path.join(dir, 'ledger.db');
  const mask = process.umask(0o077);
  let db;
  try { db = new DatabaseSync(file); }
  finally { process.umask(mask); }
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = FULL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(SCHEMA);
  } catch (error) {
    db.close();
    throw busyOr(error);
  }
  return db;
}

// SQLITE_BUSY (5) and SQLITE_LOCKED (6): another process held the write lock for the whole busy wait.
function busyOr(error) {
  if (error?.ledger) return error;
  const code = Number(error?.errcode) & 255;
  if (code === 5 || code === 6) {
    return new LedgerError('ledger_busy', 'The budget ledger is busy. Nothing was reserved; try again shortly.');
  }
  return error;
}

// Getting the write lock can take seconds, so the time is read once here, after the lock: work(at) judges
// every expiry by when it really runs. clock is a function, or a fixed time in tests.
function write(db, clock, work) {
  try { db.exec('BEGIN IMMEDIATE'); }
  catch (error) { throw busyOr(error); }
  try {
    const result = work(typeof clock === 'function' ? clock() : clock);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw busyOr(error);
  }
}

const safeAmount = (value, what) => {
  if (!Number.isSafeInteger(value) || value < 0) refuse('invalid_amount', `${what} must be a whole number of 0 or more within the safe range.`);
  return value;
};

function checkUnit(unit) {
  if (!UNIT_SET.has(unit)) refuse('unknown_unit', `Unknown unit "${unit}". Units: ${UNITS.join(', ')}.`);
  return unit;
}

function checkAmounts(amounts, what = 'amount') {
  if (!amounts || typeof amounts !== 'object' || Array.isArray(amounts)) refuse('invalid_amount', `The ${what}s must be an object of unit to whole number.`);
  const entries = Object.entries(amounts);
  for (const [unit, value] of entries) {
    checkUnit(unit);
    safeAmount(value, `The ${unit} ${what}`);
  }
  return entries;
}

function checkScopeId(id, { owner = true } = {}) {
  if (typeof id !== 'string' || !SCOPE_ID.test(id)) {
    refuse('invalid_scope_id', 'A budget scope ID is 1 to 128 characters of letters, digits and . _ : / @ -.');
  }
  if (owner && id.startsWith(RUN_PREFIX)) refuse('reserved_scope_id', 'Budget scope IDs starting with "run:" are reserved for spar.');
  return id;
}

function checkTime(ms, what) {
  if (!Number.isSafeInteger(ms) || ms <= 0) refuse('invalid_time', `${what} must be a time in epoch milliseconds.`);
  return ms;
}

// A held entry past its expiry may still have been spent (a crash after sending), so it counts as spent in
// full. Runs at the start of every ledger write.
function sweep(db, now) {
  db.prepare(`UPDATE ledger_entries SET state = 'expired', spent = held, held = 0, settled_ms = ?
    WHERE state = 'held' AND expires_ms <= ?`).run(now, now);
}

function scopeRow(db, id) {
  return db.prepare('SELECT * FROM ledger_scopes WHERE id = ?').get(id);
}

function capsOf(db, id) {
  const caps = Object.create(null);
  for (const row of db.prepare('SELECT unit, cap FROM ledger_caps WHERE scope = ?').all(id)) caps[row.unit] = row.cap;
  return caps;
}

function used(db, scope, unit) {
  const row = db.prepare(`SELECT COALESCE(SUM(spent), 0) AS spent, COALESCE(SUM(CASE WHEN state = 'held' THEN held ELSE 0 END), 0) AS held
    FROM ledger_entries WHERE scope = ? AND unit = ?`).get(scope, unit);
  const spent = Number(row.spent), held = Number(row.held);
  if (!Number.isSafeInteger(spent) || !Number.isSafeInteger(held) || !Number.isSafeInteger(spent + held)) {
    refuse('ledger_overflow', `The ${unit} total of budget scope ${scope} is outside the safe range.`);
  }
  return { spent, held };
}

const children = (db, id) => db.prepare('SELECT id FROM ledger_scopes WHERE parent = ? ORDER BY id').all(id).map(row => row.id);

function formatAmount(unit, value) {
  if (value === null) return 'no cap';
  if (unit === 'usd') {
    const exact = BigInt(value);
    const size = exact < 0n ? -exact : exact;
    const text = `${exact < 0n ? '-' : ''}${size / 1000000000n}.${String(size % 1000000000n).padStart(9, '0')}`;
    return '$' + text.replace(/0+$/, '').replace(/\.$/, '.00');
  }
  if (unit === 'seconds') return (value / 1000) + ' s';
  return String(value);
}

// Narrowing rules between a scope and its parent and children, checked inside the write transaction.
function checkNarrowing(db, id, parentId, caps, untilMs) {
  if (parentId !== null) {
    const parent = scopeRow(db, parentId);
    if (!parent) refuse('scope_unknown', `Budget scope ${parentId} does not exist.`);
    const parentCaps = capsOf(db, parentId);
    for (const [unit, cap] of Object.entries(caps)) {
      if (parentCaps[unit] !== undefined && cap > parentCaps[unit]) {
        refuse('cap_above_parent', `The ${unit} cap of ${id} (${formatAmount(unit, cap)}) is above its parent ${parentId} (${formatAmount(unit, parentCaps[unit])}).`);
      }
    }
    if (untilMs > parent.until_ms) refuse('until_after_parent', `Budget scope ${id} cannot end after its parent ${parentId}.`);
  }
  for (const child of children(db, id)) {
    const childCaps = capsOf(db, child);
    for (const [unit, cap] of Object.entries(caps)) {
      if (childCaps[unit] !== undefined && childCaps[unit] > cap) {
        refuse('cap_below_child', `The ${unit} cap of ${id} (${formatAmount(unit, cap)}) would be below its child ${child} (${formatAmount(unit, childCaps[unit])}). Lower the child first.`);
      }
    }
    if (scopeRow(db, child).until_ms > untilMs) refuse('until_before_child', `Budget scope ${id} cannot end before its child ${child}.`);
  }
}

function setCaps(db, id, caps) {
  db.prepare('DELETE FROM ledger_caps WHERE scope = ?').run(id);
  const insert = db.prepare('INSERT INTO ledger_caps (scope, unit, cap) VALUES (?, ?, ?)');
  for (const [unit, cap] of Object.entries(caps)) insert.run(id, unit, cap);
}

function normalCaps(caps = {}) {
  const result = Object.create(null);
  for (const [unit, cap] of checkAmounts(caps, 'cap')) result[unit] = cap;
  return result;
}

function addScope(db, { id, parent = null, caps = {}, untilMs, note = '' }, clock = Date.now) {
  checkScopeId(id);
  if (parent !== null) checkScopeId(parent);
  const normal = normalCaps(caps);
  checkTime(untilMs, 'The end time');
  if (typeof note !== 'string' || note.length > 500) refuse('invalid_note', 'A note is at most 500 characters.');
  return write(db, clock, now => {
    if (untilMs <= now) refuse('invalid_time', 'The end time must be in the future.');
    if (scopeRow(db, id)) refuse('scope_exists', `Budget scope ${id} already exists.`);
    // Entries outlive their scope, so a removed ID is retired: a new scope must not inherit old spending.
    if (db.prepare('SELECT 1 FROM ledger_entries WHERE scope = ? LIMIT 1').get(id)) {
      refuse('scope_id_retired', `Budget scope ID ${id} was used before and removed. Choose a new ID.`);
    }
    checkNarrowing(db, id, parent, normal, untilMs);
    db.prepare('INSERT INTO ledger_scopes (id, parent, created_ms, until_ms, note) VALUES (?, ?, ?, ?, ?)')
      .run(id, parent, now, untilMs, note);
    setCaps(db, id, normal);
    return show(db, id, { inTransaction: true });
  });
}

// caps replaces the whole cap set; setCaps and removeCaps change single units. untilMs and note change
// only when given.
function editScope(db, { id, caps, setCaps: changes, removeCaps = [], untilMs, note }, clock = Date.now) {
  checkScopeId(id);
  const normal = caps === undefined ? undefined : normalCaps(caps);
  const changed = changes === undefined ? undefined : normalCaps(changes);
  if (!Array.isArray(removeCaps)) refuse('unknown_unit', 'removeCaps is a list of units.');
  removeCaps.forEach(checkUnit);
  if (untilMs !== undefined) checkTime(untilMs, 'The end time');
  if (note !== undefined && (typeof note !== 'string' || note.length > 500)) refuse('invalid_note', 'A note is at most 500 characters.');
  return write(db, clock, now => {
    if (untilMs !== undefined && untilMs <= now) refuse('invalid_time', 'The end time must be in the future.');
    const row = scopeRow(db, id);
    if (!row) refuse('scope_unknown', `Budget scope ${id} does not exist.`);
    const nextCaps = Object.assign(Object.create(null), normal ?? capsOf(db, id), changed);
    for (const unit of removeCaps) delete nextCaps[unit];
    const nextUntil = untilMs ?? row.until_ms;
    checkNarrowing(db, id, row.parent, nextCaps, nextUntil);
    setCaps(db, id, nextCaps);
    db.prepare('UPDATE ledger_scopes SET until_ms = ?, note = ? WHERE id = ?').run(nextUntil, note ?? row.note, id);
    return show(db, id, { inTransaction: true });
  });
}

function freezeScope(db, id, reason = 'frozen by the owner', clock = Date.now) {
  checkScopeId(id);
  return write(db, clock, now => {
    if (!scopeRow(db, id)) refuse('scope_unknown', `Budget scope ${id} does not exist.`);
    db.prepare('UPDATE ledger_scopes SET frozen_ms = COALESCE(frozen_ms, ?), frozen_reason = COALESCE(frozen_reason, ?) WHERE id = ?')
      .run(now, String(reason).slice(0, 500), id);
    return show(db, id, { inTransaction: true });
  });
}

function unfreezeScope(db, id, by = 'owner', clock = Date.now) {
  checkScopeId(id);
  return write(db, clock, now => {
    if (!scopeRow(db, id)) refuse('scope_unknown', `Budget scope ${id} does not exist.`);
    db.prepare('UPDATE ledger_scopes SET frozen_ms = NULL, frozen_reason = NULL, unfrozen_ms = ?, unfrozen_by = ? WHERE id = ?')
      .run(now, String(by).slice(0, 200), id);
    return show(db, id, { inTransaction: true });
  });
}

function removeScope(db, id) {
  checkScopeId(id);
  return write(db, Date.now, () => {
    if (!scopeRow(db, id)) refuse('scope_unknown', `Budget scope ${id} does not exist.`);
    if (children(db, id).length) refuse('scope_in_use', `Budget scope ${id} has child scopes. Remove them first.`);
    if (db.prepare("SELECT 1 FROM ledger_entries WHERE scope = ? AND state = 'held' LIMIT 1").get(id)) {
      refuse('scope_in_use', `Budget scope ${id} has reservations in progress.`);
    }
    if (db.prepare('SELECT 1 FROM ledger_grants WHERE scope = ? LIMIT 1').get(id)) {
      refuse('scope_in_use', `Budget scope ${id} is granted to a connection. Revoke the grant first.`);
    }
    // Spending records stay: the ledger never deletes entries.
    db.prepare('DELETE FROM ledger_caps WHERE scope = ?').run(id);
    db.prepare('DELETE FROM ledger_scopes WHERE id = ?').run(id);
    return { id, removed: true };
  });
}

function show(db, id, { inTransaction = false } = {}) {
  const read = () => {
    const row = scopeRow(db, id);
    if (!row) refuse('scope_unknown', `Budget scope ${id} does not exist.`);
    const caps = capsOf(db, id);
    const units = Object.create(null);
    const seen = new Set([...Object.keys(caps), ...db.prepare('SELECT DISTINCT unit FROM ledger_entries WHERE scope = ?').all(id).map(r => r.unit)]);
    for (const unit of UNITS.filter(u => seen.has(u))) {
      const { spent, held } = used(db, id, unit);
      units[unit] = { cap: caps[unit] ?? null, spent, held, left: caps[unit] === undefined ? null : Math.max(0, caps[unit] - spent - held) };
    }
    return { id, parent: row.parent, until_ms: row.until_ms, frozen_ms: row.frozen_ms, frozen_reason: row.frozen_reason,
      unfrozen_ms: row.unfrozen_ms, unfrozen_by: row.unfrozen_by, note: row.note, units, children: children(db, id) };
  };
  return inTransaction ? read() : readOnly(db, read);
}

function readOnly(db, work) {
  db.exec('BEGIN');
  try { return work(); }
  finally { try { db.exec('COMMIT'); } catch { /* nothing to commit */ } }
}

function list(db) {
  return readOnly(db, () => db.prepare("SELECT id, parent, until_ms, frozen_ms FROM ledger_scopes WHERE id NOT LIKE 'run:%' ORDER BY id").all()
    .map(row => ({ ...row })));
}

// The chain must be the exact path from a root to the leaf: every scope exists, each one's parent is the
// one before it, and the first has no parent. Unknown scopes are refused, never created.
function loadChain(db, chain, now, expiresMs) {
  const rows = [];
  chain.forEach((id, index) => {
    const row = scopeRow(db, id);
    if (!row) refuse('scope_unknown', `Budget scope ${id} does not exist on this machine.`, { scope: id });
    const expected = index === 0 ? null : chain[index - 1];
    if (row.parent !== expected) refuse('scope_chain_invalid', `Budget scope chain is not a path from a root: ${id} does not follow ${expected ?? 'nothing'}.`, { scope: id });
    if (row.frozen_ms !== null) refuse('scope_frozen', `Budget scope ${id} is frozen: ${row.frozen_reason ?? 'no reason recorded'}.`, { scope: id });
    if (row.until_ms <= now) refuse('scope_expired', `Budget scope ${id} has ended.`, { scope: id });
    if (row.until_ms < expiresMs) refuse('scope_ends_too_soon', `Budget scope ${id} ends before this call could finish.`, { scope: id });
    rows.push(row);
  });
  return rows;
}

// Returns a plain copy taken by index, so a caller's object cannot show one list to the checks and
// another to the charge.
function checkChain(given) {
  if (!Array.isArray(given) || given.length > MAX_CHAIN) refuse('scope_chain_invalid', `A budget scope chain is a list of at most ${MAX_CHAIN} scope IDs, root first.`);
  const chain = Array.from({ length: given.length }, (_, index) => given[index]);
  if (new Set(chain).size !== chain.length) refuse('scope_chain_invalid', 'A budget scope chain cannot name a scope twice.');
  chain.forEach(id => checkScopeId(id, { owner: false }));
  if (chain.some(id => id.startsWith(RUN_PREFIX))) refuse('reserved_scope_id', 'Budget scope IDs starting with "run:" are reserved for spar.');
  return chain;
}

function checkContext(ctx = {}) {
  const text = (value, max) => value === undefined || value === null ? null : String(value).slice(0, max);
  const int = (value, what) => {
    if (value === undefined || value === null) return null;
    if (!Number.isSafeInteger(value) || value < 0) refuse('invalid_context', `${what} must be a whole number.`);
    return value;
  };
  return { run_id: text(ctx.run_id, 200), turn: text(ctx.turn, 200), attempt: int(ctx.attempt, 'attempt'),
    dispatch: int(ctx.dispatch, 'dispatch'), principal: ctx.principal === undefined ? null : JSON.stringify(ctx.principal).slice(0, 2000) };
}

// The implicit scope of an unscoped run: no caps, never ends, created only by spar.
function ensureRunScope(db, runId, now) {
  const id = RUN_PREFIX + runId;
  checkScopeId(id, { owner: false });
  if (!scopeRow(db, id)) db.prepare('INSERT INTO ledger_scopes (id, parent, created_ms, until_ms) VALUES (?, NULL, ?, ?)').run(id, now, NO_END);
  return id;
}

// Holds the amounts on every scope of the chain, or writes nothing and throws budget_exceeded (or another
// refusal). An empty chain with a run_id records against that run's implicit scope.
function reserve(db, { chain: given = [], amounts, ctx = {}, expiresMs }, clock = Date.now) {
  const chain = checkChain(given);
  const entries = checkAmounts(amounts);
  if (!entries.length) refuse('invalid_amount', 'A reservation needs at least one unit.');
  checkTime(expiresMs, 'The reservation expiry');
  const context = checkContext(ctx);
  if (!chain.length && !context.run_id) refuse('scope_chain_invalid', 'An unscoped reservation needs a run ID.');
  return write(db, clock, now => {
    if (expiresMs <= now) refuse('invalid_time', 'The reservation expiry must be in the future.');
    sweep(db, now);
    const scopes = chain.length ? chain : [ensureRunScope(db, context.run_id, now)];
    if (chain.length) loadChain(db, chain, now, expiresMs);
    for (const scope of scopes) {
      const caps = capsOf(db, scope);
      // A unit the call does not name needs 0, so a scope already over that cap (the owner lowered it) still refuses.
      const needs = new Map([...Object.keys(caps).map(unit => [unit, 0]), ...entries]);
      for (const [unit, amount] of needs) {
        const { spent, held } = used(db, scope, unit);
        const total = spent + held + amount;
        if (!Number.isSafeInteger(total)) refuse('ledger_overflow', `The ${unit} total of budget scope ${scope} would leave the safe range.`);
        if (caps[unit] === undefined) continue;
        if (total > caps[unit]) {
          refuse('budget_exceeded', amount
            ? `Budget scope ${scope} would pass its ${unit} cap (${formatAmount(unit, caps[unit])}; ${formatAmount(unit, spent + held)} used, ${formatAmount(unit, amount)} needed).`
            : `Budget scope ${scope} is over its ${unit} cap (${formatAmount(unit, caps[unit])}; ${formatAmount(unit, spent + held)} used).`,
          { scope, unit, cap: caps[unit], used: spent + held, needed: amount });
        }
      }
    }
    const id = randomUUID();
    const insert = db.prepare(`INSERT INTO ledger_entries (reservation_id, scope, unit, held, spent, state, expires_ms, run_id, turn,
      attempt, dispatch, principal, created_ms) VALUES (?, ?, ?, ?, 0, 'held', ?, ?, ?, ?, ?, ?, ?)`);
    for (const scope of scopes) {
      for (const [unit, amount] of entries) {
        insert.run(id, scope, unit, amount, expiresMs, context.run_id, context.turn, context.attempt, context.dispatch, context.principal, now);
      }
    }
    return { reservation_id: id, chain: scopes, amounts: Object.fromEntries(entries), expires_ms: expiresMs };
  });
}

function summary(rows) {
  const spent = Object.create(null);
  const overrun = new Set();
  for (const row of rows) {
    spent[row.unit] = row.spent;
    if (row.overrun) overrun.add(row.unit);
  }
  return { reservation_id: rows[0].reservation_id, state: rows[0].state, spent: { ...spent }, overrun: [...overrun] };
}

function entriesOf(db, id) {
  if (typeof id !== 'string' || !id) refuse('reservation_unknown', 'Unknown reservation.');
  const rows = db.prepare('SELECT * FROM ledger_entries WHERE reservation_id = ? ORDER BY scope, unit').all(id);
  if (!rows.length) refuse('reservation_unknown', 'Unknown reservation.');
  return rows;
}

// Any overrun freezes every scope of the chain: it means a call's bound failed, capped unit or not. An
// unscoped run's implicit scope has no caps and no owner, so it records the overrun and stays open.
function freezeOnOverrun(db, rows, units, now) {
  const scopes = [...new Set(rows.map(row => row.scope))].filter(scope => !scope.startsWith(RUN_PREFIX));
  if (!scopes.length) return;
  const reason = `a call used more ${units.join(' and ')} than it reserved`;
  const freeze = db.prepare('UPDATE ledger_scopes SET frozen_ms = COALESCE(frozen_ms, ?), frozen_reason = COALESCE(frozen_reason, ?) WHERE id = ?');
  for (const scope of scopes) freeze.run(now, reason, scope);
}

// Turns the hold into what was really used. Units missing from actual count as the full hold (fail
// closed). Settling twice returns the first result. A late settle after expiry only adds a positive
// difference over the expired amount, once, and never refunds.
function settle(db, id, actual = {}, clock = Date.now) {
  const given = Object.fromEntries(checkAmounts(actual, 'actual amount'));
  return write(db, clock, now => {
    sweep(db, now);
    const rows = entriesOf(db, id);
    const state = rows[0].state;
    // A released call never went out, so usage reported for it is a bug that must not lose spend silently.
    if (state === 'released' && Object.values(given).some(value => value > 0)) {
      refuse('reservation_released', 'This reservation was released as never sent, but usage was reported for it.');
    }
    if (state === 'settled' || state === 'released') return summary(rows);
    const reserved = new Set(rows.map(row => row.unit));
    for (const unit of Object.keys(given)) {
      if (!reserved.has(unit)) refuse('unknown_unit', `The reservation did not hold ${unit}.`);
    }
    const over = new Set();
    const update = db.prepare(`UPDATE ledger_entries SET spent = ?, held = 0, state = 'settled', settled_ms = ?, overrun = ?
      WHERE reservation_id = ? AND scope = ? AND unit = ?`);
    for (const row of rows) {
      const base = state === 'held' ? row.held : row.spent;
      const value = given[row.unit] ?? base;
      const overrun = value > base;
      if (overrun) over.add(row.unit);
      const spent = state === 'held' ? value : Math.max(row.spent, value);
      if (!Number.isSafeInteger(spent)) refuse('ledger_overflow', 'The settled amount is outside the safe range.');
      update.run(spent, now, overrun ? 1 : 0, id, row.scope, row.unit);
    }
    if (over.size) freezeOnOverrun(db, rows, [...over], now);
    return summary(entriesOf(db, id));
  });
}

// For a call that never went out: nothing was spent.
function release(db, id, clock = Date.now) {
  return write(db, clock, now => {
    sweep(db, now);
    const rows = entriesOf(db, id);
    if (rows[0].state === 'released') return summary(rows);
    if (rows[0].state !== 'held') refuse('reservation_not_held', 'This reservation was already settled or expired, so it cannot be released.');
    db.prepare("UPDATE ledger_entries SET held = 0, spent = 0, state = 'released', settled_ms = ? WHERE reservation_id = ?").run(now, id);
    return summary(entriesOf(db, id));
  });
}

function expiryFor(deadlineMs) {
  checkTime(deadlineMs, 'The dispatch deadline');
  return deadlineMs + TEARDOWN_GRACE_MS + EXPIRY_MARGIN_MS;
}

// Grants say which connections may name which scopes (used when runs are metered). Data only here.
function checkConnection(connection) {
  if (typeof connection !== 'string' || !/^[A-Za-z0-9._:@*-]{1,200}$/.test(connection)) refuse('invalid_connection', 'Unknown connection name.');
  return connection;
}

function grant(db, { connection, kind = 'grant', scope = '' }, clock = Date.now) {
  checkConnection(connection);
  if (!GRANT_KINDS.has(kind)) refuse('invalid_grant', `Unknown grant kind ${kind}.`);
  if (kind === 'unscoped') {
    if (scope) refuse('invalid_grant', 'An unscoped mark names no scope.');
  } else checkScopeId(scope);
  if (kind === 'default_remote' && connection !== '*remote') refuse('invalid_grant', 'The default for remote clients uses the connection *remote.');
  return write(db, clock, now => {
    if (scope && !scopeRow(db, scope)) refuse('scope_unknown', `Budget scope ${scope} does not exist.`);
    db.prepare('INSERT OR IGNORE INTO ledger_grants (connection, kind, scope, created_ms) VALUES (?, ?, ?, ?)').run(connection, kind, scope, now);
    return grants(db, connection, true);
  });
}

function revoke(db, { connection, kind = 'grant', scope = '' }) {
  checkConnection(connection);
  if (!GRANT_KINDS.has(kind)) refuse('invalid_grant', `Unknown grant kind ${kind}.`);
  return write(db, Date.now, () => {
    db.prepare('DELETE FROM ledger_grants WHERE connection = ? AND kind = ? AND scope = ?').run(connection, kind, scope);
    return grants(db, connection, true);
  });
}

function grants(db, connection, inTransaction = false) {
  const read = () => db.prepare('SELECT connection, kind, scope FROM ledger_grants WHERE (? IS NULL OR connection = ?) ORDER BY connection, kind, scope')
    .all(connection ?? null, connection ?? null).map(row => ({ ...row }));
  return inTransaction ? read() : readOnly(db, read);
}

module.exports = { UNITS, formatAmount, LedgerError, TEARDOWN_GRACE_MS, ledgerDir, open, addScope, editScope, freezeScope, unfreezeScope,
  removeScope, show, list, reserve, settle, release, expiryFor, grant, revoke, grants };

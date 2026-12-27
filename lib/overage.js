'use strict';

// The dollar bound on Claude's paid extra usage. "spar players overage <player> on" allows an amount in
// total, not per day: when it is used, spar stops that player until the owner allows more. The record is
// its own file, because a match without history still spends money and must count.
// There is one record per subscription account, because all profiles of it spend the same money. An amount
// that was allowed while spar could not read the sign-in is kept under the player ID, and joins the record
// of the account as soon as that is known.
// Only the owner's command starts a total. Without a saved one nothing is left, so a record that was removed
// never turns a used amount into a new one.
// Amounts are whole billionths of a dollar, like the unit ledger, so sums are exact.
const { randomUUID } = require('node:crypto');
const { privateJson } = require('./private-json');
const { lockScope } = require('./anthropic-budget');

const USD = 1e9;
const DEFAULT_LIMIT = 5 * USD;
// Less than a cent cannot pay for a turn.
const SMALLEST = USD / 100;
const whole = value => Number.isSafeInteger(value) && value >= 0;
const dollars = amount => '$' + (amount / USD).toFixed(2);

function parseLimit(text) {
  const match = /^\$?(\d{1,6})(?:\.(\d{1,2}))?$/.exec(text ?? '');
  const limit = match ? Number(match[1]) * USD + Number((match[2] ?? '').padEnd(2, '0')) * SMALLEST : 0;
  if (!limit) throw new Error('Give the most to spend in dollars, for example --amount 5.');
  return limit;
}

// How long a new total keeps a hold whose process spar cannot check. No turn runs a day.
const UNCHECKED_LIFE = 24 * 3600000;

// Whether the spar process that took a hold still runs. On another computer or in another container spar
// cannot look, so there it counts as running for a day. The name of this computer can change with its
// network, so without that end the owner could never free the hold of an earlier crash.
function running({ pid, scope, started_at: started }) {
  // Earlier releases kept no process ID. A renewal recovers those interrupted holds.
  if (!pid) return false;
  if (!scope || scope !== lockScope()) return Date.now() - started < UNCHECKED_LIFE;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function createOverage({ home }) {
  // A lost write here loses money, so wait up to 5 seconds for another process.
  const store = privateJson(home, 'overage', { attempts: 500,
    help: 'To start a new total, run: spar players overage <player> on --amount <dollars>.' });
  function checked(saved) {
    if (!saved || !whole(saved.limit) || !whole(saved.spent) || !saved.holds || typeof saved.holds !== 'object' ||
        !Object.values(saved.holds).every(hold => hold && whole(hold.amount)) || ![undefined, true].includes(saved.unknown)) throw store.damaged();
    return saved;
  }
  // The account comes first. A legacy player contributes spending and holds, but supplies the
  // limit only when the account has none. Gives nothing when neither has a record.
  function record(data, key, player) {
    const saved = [...new Set([key, player])].filter(name => name && Object.hasOwn(data, name)).map(name => checked(data[name]));
    if (!saved.length) return;
    const { limit } = saved[0], spent = saved.reduce((sum, item) => sum + item.spent, 0);
    // After a turn of unknown cost the amount stays used up, whichever record of the join counted it.
    const unknown = saved.some(item => item.unknown);
    return { limit,
      spent: Math.min(Number.MAX_SAFE_INTEGER, unknown ? Math.max(spent, limit) : spent),
      holds: Object.assign({}, ...saved.map(({ holds }) => holds)), ...(unknown && { unknown }) };
  }
  function save(data, key, player, saved) {
    if (player !== key) delete data[player];
    data[key] = saved;
  }
  // A turn that moved onto extra usage while it ran had no dollar limit. Until its cost is known it can have
  // used everything that is left, also when another turn already holds that money.
  // A limit of 0 is the record of a turn that was counted after the owner's total had gone missing.
  const summary = ({ limit = 0, spent = 0, holds = {}, unknown = false } = {}) => {
    if (!limit) return { limit, spent, held: 0, left: 0, missing: true };
    const all = Object.values(holds), sum = all.reduce((total, { amount }) => total + amount, 0);
    const held = all.some(hold => hold.uncapped) ? Math.max(sum, limit - spent) : sum;
    const result = { limit, spent, held, left: Math.max(0, limit - spent - held) };
    if (unknown === true) result.unknown = true;
    return result;
  };
  return {
    status: (key, player) => summary(record(store.read(), key, player)),
    // Starts a new total, also when the file is damaged. What the other allowed players had spent is then
    // unknown, so theirs counts as used up until the owner allows them again.
    // The hold of a turn that still runs stays, or a second turn could spend the same dollars. The hold of
    // a process that ended goes: this is how the owner frees the money of an interrupted turn.
    allow(key, player, limit = DEFAULT_LIMIT, others = []) {
      return store.update((data, repaired) => {
        if (repaired) for (const other of others) data[other] = { limit: DEFAULT_LIMIT, spent: DEFAULT_LIMIT, holds: {} };
        let holds = {};
        try { holds = Object.fromEntries(Object.entries(record(data, key, player)?.holds ?? {}).filter(([, hold]) => running(hold))); }
        catch { /* a damaged record names no holds */ }
        const saved = { limit, spent: 0, holds };
        save(data, key, player, saved);
        return summary(saved);
      }, { repair: true });
    },
    // Sets aside everything that is left for one turn, so two turns can never spend the same dollars.
    // Nothing is held when less than a cent is left, unless the turn is already running (started). A stopped
    // turn can still have billed the full remainder. Without a record of the total nothing is ever held.
    // A hold ends only in settle() or with a new total. When spar died during the turn, its cost is unknown,
    // so the hold keeps counting as spent, also after the plan limit has reset.
    hold(key, player, { started = false } = {}) {
      return store.update(data => {
        const saved = record(data, key, player);
        const { left, missing } = summary(saved);
        if (missing || (left < SMALLEST && !started)) return null;
        const token = randomUUID(), amount = left;
        const hold = { amount, pid: process.pid, scope: lockScope(), started_at: Date.now(), ...(started && { uncapped: true }) };
        save(data, key, player, { ...saved, holds: { ...saved.holds, [token]: hold } });
        return { token, amount, uncapped: started };
      });
    },
    // Counts a turn, in one write with the end of its hold. Without a known cost the whole hold counts. A
    // turn that had no dollar limit, or no hold, then uses up the whole amount, whichever turn ends first.
    // The record keeps that as a mark, which only a new total clears: a record that joins it later cannot
    // make the money free again.
    settle(key, player, hold, cost) {
      store.update(data => {
        // Another process can have joined the record that has this hold to its account.
        const at = hold && Object.keys(data).find(name => data[name]?.holds?.[hold.token]);
        if (at && at !== player) key = player = at;
        let saved = record(data, key, player);
        // A turn that cost nothing needs no record. One that ran is counted in a record with no total.
        if (!saved && cost === 0) return;
        saved ??= { limit: 0, spent: 0, holds: {} };
        const unknown = cost === undefined && (!hold || hold.uncapped);
        const spent = !saved.limit ? saved.spent + (cost ?? hold?.amount ?? 0)
          : unknown ? Math.max(saved.spent, saved.limit)
          : saved.spent + (cost ?? hold.amount);
        const holds = { ...saved.holds };
        if (hold) delete holds[hold.token];
        save(data, key, player, { ...saved, holds, spent: Math.min(Number.MAX_SAFE_INTEGER, spent), ...(unknown && { unknown }) });
      });
    },
  };
}

module.exports = { createOverage, parseLimit, dollars, USD, SMALLEST };

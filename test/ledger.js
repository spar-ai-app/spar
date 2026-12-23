'use strict';
// The unit ledger (lib/ledger.js) and spar budget (lib/ledger-cli.js).
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const ledger = require('../lib/ledger');
const { runBudget, parseAmount, parseDate } = require('../lib/ledger-cli');

const BIN = path.join(__dirname, '..', 'bin', 'spar.js');
const DAY = 86400000;
const code = (expected, work) => assert.throws(work, error => {
  assert.equal(error.code, expected, error.message);
  return true;
});

// Workers reserve one unit at a time against the same ledger file until refused, then report.
const WORKER = `
const ledger = require(process.argv[1]);
const [dir, chain, unit, until] = [process.argv[2], JSON.parse(process.argv[3]), process.argv[4], Number(process.argv[5])];
process.env.SPAR_LEDGER_DIR = dir;
const db = ledger.open(dir);
let won = 0, busy = 0;
for (;;) {
  try { ledger.reserve(db, { chain, amounts: { [unit]: 1 }, ctx: { run_id: 'r' }, expiresMs: until }); won++; }
  catch (error) {
    if (error.code === 'ledger_busy') { busy++; continue; }
    if (error.code !== 'budget_exceeded') { console.error(error.message); process.exit(3); }
    break;
  }
}
process.stdout.write(JSON.stringify({ won, busy }));
`;

function race(dir, chain, unit, until, processes = 4) {
  return Promise.all(Array.from({ length: processes }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), '-e', WORKER,
      path.join(__dirname, '..', 'lib', 'ledger.js'), dir, JSON.stringify(chain), unit, String(until)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', data => { out += data; });
    child.stderr.on('data', data => { err += data; });
    child.on('error', reject);
    child.on('close', status => status === 0 ? resolve(JSON.parse(out)) : reject(new Error(`worker ${status}: ${err}`)));
  })));
}

module.exports = async function (ok) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-ledger-'));
  const dir = path.join(root, 'ledger');
  const previous = process.env.SPAR_LEDGER_DIR;
  process.env.SPAR_LEDGER_DIR = dir;
  const now = Date.now();
  const until = now + 30 * DAY;
  const expires = now + DAY;
  const db = ledger.open(dir);
  try {
    if (process.getuid) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    if (process.getuid) assert.equal(fs.statSync(path.join(dir, 'ledger.db')).mode & 0o077, 0);
    ok('ledger: its own private SQLite file');

    // Hierarchy: narrowing only.
    ledger.addScope(db, { id: 'owner-1', caps: { tokens: 100, usd: 5e9 }, untilMs: until });
    ledger.addScope(db, { id: 'agent-a', parent: 'owner-1', caps: { tokens: 80 }, untilMs: until - DAY });
    ledger.addScope(db, { id: 'agent-b', parent: 'owner-1', caps: { tokens: 80, seconds: 60000 }, untilMs: until - DAY });
    code('cap_above_parent', () => ledger.addScope(db, { id: 'agent-c', parent: 'owner-1', caps: { tokens: 101 }, untilMs: until - DAY }));
    code('until_after_parent', () => ledger.addScope(db, { id: 'agent-c', parent: 'owner-1', untilMs: until + DAY }));
    code('scope_unknown', () => ledger.addScope(db, { id: 'agent-c', parent: 'nobody', untilMs: until }));
    code('scope_exists', () => ledger.addScope(db, { id: 'agent-a', parent: 'owner-1', untilMs: until - DAY }));
    code('reserved_scope_id', () => ledger.addScope(db, { id: 'run:x', untilMs: until }));
    code('invalid_scope_id', () => ledger.addScope(db, { id: 'has space', untilMs: until }));
    code('unknown_unit', () => ledger.addScope(db, { id: 'agent-c', parent: 'owner-1', caps: { watts: 1 }, untilMs: until - DAY }));
    code('invalid_amount', () => ledger.addScope(db, { id: 'agent-c', parent: 'owner-1', caps: { tokens: -1 }, untilMs: until - DAY }));
    code('invalid_amount', () => ledger.addScope(db, { id: 'agent-c', parent: 'owner-1', caps: { usd: 2 ** 53 }, untilMs: until - DAY }));
    code('cap_below_child', () => ledger.editScope(db, { id: 'owner-1', setCaps: { tokens: 79 } }));
    // Adding a parent cap below a child's existing cap is refused too.
    code('cap_below_child', () => ledger.editScope(db, { id: 'owner-1', setCaps: { seconds: 1000 } }));
    code('until_before_child', () => ledger.editScope(db, { id: 'owner-1', untilMs: until - 2 * DAY }));
    code('cap_above_parent', () => ledger.editScope(db, { id: 'agent-a', setCaps: { usd: 6e9 } }));
    assert.equal(ledger.editScope(db, { id: 'agent-a', setCaps: { usd: 4e9 } }).units.usd.cap, 4e9);
    assert.equal(ledger.editScope(db, { id: 'agent-a', removeCaps: ['usd'] }).units.usd, undefined);
    ok('ledger: a child can never cap a unit above its parent or end after it, in either order of edits');

    // A child cannot spend past its parent, and siblings together cannot either.
    const a = ['owner-1', 'agent-a'], b = ['owner-1', 'agent-b'];
    const first = ledger.reserve(db, { chain: a, amounts: { tokens: 70 }, ctx: { run_id: 'r1' }, expiresMs: expires });
    code('budget_exceeded', () => ledger.reserve(db, { chain: a, amounts: { tokens: 11 }, ctx: { run_id: 'r1' }, expiresMs: expires }));
    code('budget_exceeded', () => ledger.reserve(db, { chain: b, amounts: { tokens: 31 }, ctx: { run_id: 'r2' }, expiresMs: expires }));
    const second = ledger.reserve(db, { chain: b, amounts: { tokens: 30 }, ctx: { run_id: 'r2' }, expiresMs: expires });
    assert.deepEqual(ledger.show(db, 'owner-1').units.tokens, { cap: 100, spent: 0, held: 100, left: 0 });
    let refused;
    try { ledger.reserve(db, { chain: b, amounts: { tokens: 1 }, ctx: { run_id: 'r2' }, expiresMs: expires }); }
    catch (error) { refused = error; }
    assert.equal(refused.code, 'budget_exceeded');
    assert.equal(refused.scope, 'owner-1');
    assert.equal(refused.unit, 'tokens');
    ok('ledger: a child cannot spend past its parent, nor siblings together (refusal names the scope and unit)');

    // Chains must be a path from a root, every scope known.
    code('scope_chain_invalid', () => ledger.reserve(db, { chain: ['agent-a'], amounts: { tokens: 1 }, ctx: { run_id: 'r' }, expiresMs: expires }));
    code('scope_chain_invalid', () => ledger.reserve(db, { chain: ['agent-a', 'owner-1'], amounts: { tokens: 1 }, ctx: { run_id: 'r' }, expiresMs: expires }));
    code('scope_chain_invalid', () => ledger.reserve(db, { chain: ['owner-1', 'agent-a', 'agent-b'], amounts: { tokens: 1 }, ctx: { run_id: 'r' }, expiresMs: expires }));
    code('scope_unknown', () => ledger.reserve(db, { chain: ['owner-1', 'ghost'], amounts: { tokens: 1 }, ctx: { run_id: 'r' }, expiresMs: expires }));
    code('reserved_scope_id', () => ledger.reserve(db, { chain: ['run:r1'], amounts: { tokens: 1 }, ctx: { run_id: 'r' }, expiresMs: expires }));
    code('scope_chain_invalid', () => ledger.reserve(db, { chain: ['owner-1', 'owner-1'], amounts: { tokens: 1 }, ctx: { run_id: 'r' }, expiresMs: expires }));
    code('unknown_unit', () => ledger.reserve(db, { chain: a, amounts: { watts: 1 }, ctx: { run_id: 'r' }, expiresMs: expires }));
    code('scope_ends_too_soon', () => ledger.reserve(db, { chain: a, amounts: { usd: 1 }, ctx: { run_id: 'r' }, expiresMs: until }));
    ok('ledger: a chain must be the exact path from a root, with known scopes, units and an end after the hold');

    // Settle: actual below the hold frees the rest; idempotent; release only from held.
    const settled = ledger.settle(db, first.reservation_id, { tokens: 40 });
    assert.deepEqual(settled, { reservation_id: first.reservation_id, state: 'settled', spent: { tokens: 40 }, overrun: [] });
    assert.deepEqual(ledger.settle(db, first.reservation_id, { tokens: 1 }), settled);
    code('reservation_not_held', () => ledger.release(db, first.reservation_id));
    const released = ledger.release(db, second.reservation_id);
    assert.equal(released.state, 'released');
    assert.deepEqual(ledger.release(db, second.reservation_id), released);
    assert.deepEqual(ledger.show(db, 'owner-1').units.tokens, { cap: 100, spent: 40, held: 0, left: 60 });
    assert.deepEqual(ledger.show(db, 'agent-a').units.tokens, { cap: 80, spent: 40, held: 0, left: 40 });
    code('reservation_unknown', () => ledger.settle(db, 'nope', {}));
    ok('ledger: settle and release are idempotent, never count a hold twice, and roll up to the parent');

    // Overrun freezes the whole chain; descendants are blocked; unfreeze is the owner's.
    const over = ledger.reserve(db, { chain: a, amounts: { tokens: 10, requests: 1 }, ctx: { run_id: 'r3' }, expiresMs: expires });
    const result = ledger.settle(db, over.reservation_id, { tokens: 15, requests: 1 });
    assert.deepEqual(result.overrun, ['tokens']);
    assert.ok(ledger.show(db, 'owner-1').frozen_ms);
    assert.ok(ledger.show(db, 'agent-a').frozen_ms);
    code('scope_frozen', () => ledger.reserve(db, { chain: b, amounts: { tokens: 1 }, ctx: { run_id: 'r4' }, expiresMs: expires }));
    ledger.unfreezeScope(db, 'owner-1');
    ledger.unfreezeScope(db, 'agent-a');
    assert.equal(ledger.show(db, 'owner-1').unfrozen_by, 'owner');
    // An overrun of any unit freezes the chain, capped or not: it means a call's bound failed.
    const free = ledger.reserve(db, { chain: a, amounts: { requests: 1 }, ctx: { run_id: 'r5' }, expiresMs: expires });
    assert.deepEqual(ledger.settle(db, free.reservation_id, { requests: 2 }).overrun, ['requests']);
    assert.ok(ledger.show(db, 'owner-1').frozen_ms);
    assert.ok(ledger.show(db, 'agent-a').frozen_ms);
    ledger.unfreezeScope(db, 'owner-1');
    ledger.unfreezeScope(db, 'agent-a');
    // An unscoped run's implicit scope records the overrun but is never frozen, and the owner cannot freeze one.
    const loose = ledger.reserve(db, { chain: [], amounts: { requests: 1 }, ctx: { run_id: 'r5b' }, expiresMs: expires });
    assert.deepEqual(ledger.settle(db, loose.reservation_id, { requests: 3 }).overrun, ['requests']);
    assert.equal(ledger.show(db, 'run:r5b').frozen_ms, null);
    code('reserved_scope_id', () => ledger.freezeScope(db, 'run:r5b'));
    ok('ledger: an overrun of any unit freezes the chain until the owner unfreezes it; implicit run scopes are never frozen');

    // The owner may lower a cap below what is used: the edit succeeds, new holds are refused, and holds made
    // before the edit still settle without a freeze.
    ledger.addScope(db, { id: 'lower', caps: { tokens: 10 }, untilMs: until });
    const before = ledger.reserve(db, { chain: ['lower'], amounts: { tokens: 6 }, ctx: { run_id: 'l' }, expiresMs: expires });
    assert.equal(ledger.editScope(db, { id: 'lower', setCaps: { tokens: 2 } }).units.tokens.cap, 2);
    code('budget_exceeded', () => ledger.reserve(db, { chain: ['lower'], amounts: { tokens: 0 }, ctx: { run_id: 'l' }, expiresMs: expires }));
    assert.deepEqual(ledger.settle(db, before.reservation_id, { tokens: 5 }).overrun, []);
    assert.equal(ledger.show(db, 'lower').frozen_ms, null);
    code('budget_exceeded', () => ledger.reserve(db, { chain: ['lower'], amounts: { tokens: 1 }, ctx: { run_id: 'l' }, expiresMs: expires }));
    // Removing a scope with a hold in progress is refused; so is an edit that ends a child after its parent.
    ledger.addScope(db, { id: 'held-root', untilMs: until });
    const pending = ledger.reserve(db, { chain: ['held-root'], amounts: { requests: 1 }, ctx: { run_id: 'h' }, expiresMs: expires });
    code('scope_in_use', () => ledger.removeScope(db, 'held-root'));
    ledger.addScope(db, { id: 'held-kid', parent: 'held-root', untilMs: until - DAY });
    code('until_after_parent', () => ledger.editScope(db, { id: 'held-kid', untilMs: until + DAY }));
    // A released call that later reports usage is refused, so no spend is silently lost.
    ledger.release(db, pending.reservation_id);
    code('reservation_released', () => ledger.settle(db, pending.reservation_id, { requests: 1 }));
    assert.equal(ledger.settle(db, pending.reservation_id, { requests: 0 }).state, 'released');
    ok('ledger: lowering a cap below use refuses new holds and lets earlier holds settle; removal with a hold and late child end refused; usage after release refused');

    // A call that names one unit still uses the others, so a capped unit that is already over its cap refuses
    // the call on every scope of the chain. Exactly at the cap is not over it.
    ledger.addScope(db, { id: 'union', caps: { tokens: 100, requests: 10 }, untilMs: until });
    ledger.addScope(db, { id: 'union-kid', parent: 'union', caps: { requests: 10 }, untilMs: until - DAY });
    const refusal = work => {
      try { work(); } catch (error) { return error; }
      return assert.fail('expected a refusal');
    };
    const ask = (chain, amounts = { requests: 1 }) => ledger.reserve(db, { chain, amounts, ctx: { run_id: 'u' }, expiresMs: expires });
    const heldTokens = ask(['union'], { tokens: 80 });
    for (const settle of [false, true]) {
      if (settle) ledger.settle(db, heldTokens.reservation_id, { tokens: 80 });
      ledger.editScope(db, { id: 'union', setCaps: { tokens: 50 } });
      const before = [ledger.show(db, 'union').units, ledger.show(db, 'union-kid').units];
      for (const chain of [['union'], ['union', 'union-kid']]) {
        const error = refusal(() => ask(chain));
        assert.deepEqual([error.code, error.scope, error.unit, error.cap, error.used, error.needed], ['budget_exceeded', 'union', 'tokens', 50, 80, 0]);
        assert.equal(error.message, 'Budget scope union is over its tokens cap (50; 80 used).');
      }
      assert.deepEqual([ledger.show(db, 'union').units, ledger.show(db, 'union-kid').units], before, 'a refusal writes nothing');
      ledger.editScope(db, { id: 'union', setCaps: { tokens: 80 } });
      ledger.release(db, ask(['union', 'union-kid']).reservation_id);
    }
    // The same cap lowered by another process between two calls.
    const other = ledger.open(dir);
    try { ledger.editScope(other, { id: 'union', setCaps: { tokens: 79 } }); } finally { other.close(); }
    code('budget_exceeded', () => ask(['union', 'union-kid']));
    ledger.editScope(db, { id: 'union', removeCaps: ['tokens'] });
    ask(['union', 'union-kid']);
    ok('ledger: a unit over its cap refuses calls that do not name it, on every scope of the chain');

    // Expiry counts the hold as spent; a late settle adds only a positive difference, once.
    const late = ledger.reserve(db, { chain: a, amounts: { tokens: 10 }, ctx: { run_id: 'r6' }, expiresMs: now + 1000 }, now);
    ledger.reserve(db, { chain: a, amounts: { usd: 1 }, ctx: { run_id: 'r7' }, expiresMs: expires }, now + 2000);
    const spentBefore = ledger.show(db, 'agent-a').units.tokens.spent;
    assert.equal(ledger.settle(db, late.reservation_id, { tokens: 4 }, now + 3000).spent.tokens, 10);
    assert.equal(ledger.show(db, 'agent-a').units.tokens.spent, spentBefore);
    const late2 = ledger.reserve(db, { chain: a, amounts: { tokens: 5 }, ctx: { run_id: 'r8' }, expiresMs: now + 1000 }, now);
    ledger.release(db, ledger.reserve(db, { chain: a, amounts: { usd: 1 }, ctx: { run_id: 'r9' }, expiresMs: expires }, now + 2000).reservation_id, now + 2000);
    assert.equal(ledger.show(db, 'agent-a').units.tokens.spent, spentBefore + 5);
    const lateOver = ledger.settle(db, late2.reservation_id, { tokens: 8 }, now + 3000);
    assert.equal(lateOver.spent.tokens, 8);
    assert.deepEqual(lateOver.overrun, ['tokens']);
    assert.equal(ledger.show(db, 'agent-a').units.tokens.spent, spentBefore + 8);
    assert.equal(ledger.settle(db, late2.reservation_id, { tokens: 50 }, now + 4000).spent.tokens, 8);
    ledger.unfreezeScope(db, 'owner-1');
    ledger.unfreezeScope(db, 'agent-a');
    ok('ledger: an expired hold counts as spent; a late settle adds only the positive difference, once, and never refunds');

    // The time is read once, after the write lock: a call that waited for another process is judged by when
    // it got the lock. Each wait here moves the clock 10 s while BEGIN IMMEDIATE blocks.
    const realNow = Date.now;
    const T = now + DAY / 2;
    let clock = T, reads = 0;
    const waiting = { prepare: sql => db.prepare(sql), exec(sql) { if (sql === 'BEGIN IMMEDIATE') clock += 10000; return db.exec(sql); } };
    ledger.addScope(db, { id: 'clock', caps: { tokens: 100 }, untilMs: until });
    const hold = expiresMs => ledger.reserve(db, { chain: ['clock'], amounts: { tokens: 10 }, ctx: { run_id: 'c' }, expiresMs }, T);
    const toRelease = hold(T + 5000), toSettle = hold(T + 5000);
    const spent = () => ledger.show(db, 'clock').units.tokens;
    Date.now = () => { reads++; return clock; };
    try {
      const after = work => { clock = T; reads = 0; try { return work(); } finally { assert.equal(reads, 1, 'one reading per call'); } };
      code('invalid_time', () => after(() => ledger.reserve(waiting, { chain: ['clock'], amounts: { tokens: 1 }, ctx: { run_id: 'c' }, expiresMs: T + 5000 })));
      assert.deepEqual(spent(), { cap: 100, spent: 0, held: 20, left: 80 }, 'the refusal wrote nothing');
      code('reservation_not_held', () => after(() => ledger.release(waiting, toRelease.reservation_id)));
      assert.equal(after(() => ledger.settle(waiting, toSettle.reservation_id, { tokens: 4 })).spent.tokens, 10, 'expired while waiting, so no refund');
      ledger.settle(db, toRelease.reservation_id, {}, T + 10000);
      assert.deepEqual(spent(), { cap: 100, spent: 20, held: 0, left: 80 });
      code('invalid_time', () => after(() => ledger.addScope(waiting, { id: 'clock-late', untilMs: T + 5000 })));
      code('invalid_time', () => after(() => ledger.editScope(waiting, { id: 'clock', untilMs: T + 5000 })));
      assert.equal(ledger.show(db, 'clock').until_ms, until);
      assert.equal(after(() => ledger.freezeScope(waiting, 'clock')).frozen_ms, T + 10000);
      assert.equal(after(() => ledger.unfreezeScope(waiting, 'clock')).unfrozen_ms, T + 10000);
      after(() => ledger.grant(waiting, { connection: 'client-clock', scope: 'clock' }));
      assert.equal(db.prepare("SELECT created_ms FROM ledger_grants WHERE connection = 'client-clock'").get().created_ms, T + 10000);
      // A scope that ends during the wait refuses too.
      ledger.addScope(db, { id: 'clock-ends', untilMs: T + 5000 }, T);
      code('scope_expired', () => after(() => ledger.reserve(waiting, { chain: ['clock-ends'], amounts: { tokens: 1 }, ctx: { run_id: 'c' }, expiresMs: T + 20000 })));
    } finally { Date.now = realNow; }
    // The same with a real second process holding the lock past the expiry.
    const blocker = spawn(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), '-e', `
const db = require(process.argv[1]).open(process.argv[2]);
db.exec('BEGIN IMMEDIATE');
const end = Date.now() + 3000;
process.stdout.write(String(end), () => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, end - Date.now()));
  db.exec('COMMIT');
});`, path.join(__dirname, '..', 'lib', 'ledger.js'), dir], { stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = new Promise(resolve => blocker.on('close', resolve));
    const end = Number(await new Promise((resolve, reject) => { blocker.stdout.once('data', resolve); blocker.on('error', reject); }));
    code('invalid_time', () => ledger.reserve(db, { chain: ['clock'], amounts: { tokens: 1 }, ctx: { run_id: 'c' }, expiresMs: end - 500 }));
    assert.equal(await exited, 0);
    assert.equal(spent().held, 0);
    ok('ledger: the clock is read once after the write lock, so a call that waited past an expiry is refused');

    // Removal and grants.
    code('scope_in_use', () => ledger.removeScope(db, 'owner-1'));
    ledger.addScope(db, { id: 'agent-d', parent: 'owner-1', untilMs: until - DAY });
    ledger.grant(db, { connection: 'client-1', scope: 'agent-d', kind: 'required' });
    code('scope_in_use', () => ledger.removeScope(db, 'agent-d'));
    code('scope_unknown', () => ledger.grant(db, { connection: 'client-1', scope: 'ghost' }));
    code('invalid_grant', () => ledger.grant(db, { connection: 'client-1', kind: 'default_remote', scope: 'agent-d' }));
    ledger.grant(db, { connection: '*remote', kind: 'default_remote', scope: 'agent-d' });
    ledger.grant(db, { connection: 'client-2', kind: 'unscoped' });
    assert.deepEqual(ledger.grants(db, 'client-2'), [{ connection: 'client-2', kind: 'unscoped', scope: '' }]);
    ledger.revoke(db, { connection: 'client-1', kind: 'required', scope: 'agent-d' });
    ledger.revoke(db, { connection: '*remote', kind: 'default_remote', scope: 'agent-d' });
    assert.deepEqual(ledger.removeScope(db, 'agent-d'), { id: 'agent-d', removed: true });
    ok('ledger: scopes with children, holds or grants cannot be removed; grant kinds are stored without a second migration');

    // An unscoped reservation records against the run's implicit scope, which has no caps.
    const unscoped = ledger.reserve(db, { chain: [], amounts: { seconds: 1000, requests: 1 }, ctx: { run_id: 'run-77', attempt: 1, dispatch: 1 }, expiresMs: expires });
    assert.deepEqual(unscoped.chain, ['run:run-77']);
    ledger.settle(db, unscoped.reservation_id, { seconds: 400, requests: 1 });
    assert.equal(ledger.show(db, 'run:run-77').units.seconds.spent, 400);
    assert.ok(!ledger.list(db).some(scope => scope.id.startsWith('run:')));
    code('scope_chain_invalid', () => ledger.reserve(db, { chain: [], amounts: { requests: 1 }, expiresMs: expires }));
    ok('ledger: unscoped runs record their units against an implicit uncapped run scope');

    // Two OS processes per unit race against one cap: never over, exact totals.
    for (const unit of ledger.UNITS) {
      const id = `race-${unit}`;
      ledger.addScope(db, { id, caps: { [unit]: 40 }, untilMs: until });
      ledger.addScope(db, { id: `${id}-kid`, parent: id, caps: { [unit]: 40 }, untilMs: until - DAY });
      const results = await race(dir, [id, `${id}-kid`], unit, expires);
      assert.equal(results.reduce((sum, r) => sum + r.won, 0), 40, `${unit}: ${JSON.stringify(results)}`);
      assert.deepEqual(ledger.show(db, id).units[unit], { cap: 40, spent: 0, held: 40, left: 0 });
    }
    ok('ledger: four processes racing on each unit (tokens, seconds, frames, requests, usd) hold exactly the cap, never more');

    // The caller's seam acceptance, in usd: a $0.50 child under a $1.00 parent admits two of ten $0.20 holds;
    // two $0.80 siblings racing from separate processes admit five in total.
    const dollar = 1e9;
    ledger.addScope(db, { id: 'seam-parent', caps: { usd: dollar }, untilMs: until });
    ledger.addScope(db, { id: 'seam-half', parent: 'seam-parent', caps: { usd: dollar / 2 }, untilMs: until - DAY });
    let admitted = 0;
    for (let i = 0; i < 10; i++) {
      try { ledger.reserve(db, { chain: ['seam-parent', 'seam-half'], amounts: { usd: dollar / 5 }, ctx: { run_id: 's' }, expiresMs: expires }); admitted++; }
      catch (error) { assert.equal(error.code, 'budget_exceeded'); }
    }
    assert.equal(admitted, 2);
    assert.equal(ledger.show(db, 'seam-parent').units.usd.held, 0.4 * dollar);
    ledger.addScope(db, { id: 'seam-root', caps: { usd: dollar }, untilMs: until });
    ledger.addScope(db, { id: 'seam-a', parent: 'seam-root', caps: { usd: 0.8 * dollar }, untilMs: until - DAY });
    ledger.addScope(db, { id: 'seam-b', parent: 'seam-root', caps: { usd: 0.8 * dollar }, untilMs: until - DAY });
    const STEP = `
const ledger = require(process.argv[1]);
const db = ledger.open(process.argv[2]);
let won = 0;
for (let i = 0; i < 10; i++) {
  try { ledger.reserve(db, { chain: JSON.parse(process.argv[3]), amounts: { usd: 2e8 }, ctx: { run_id: 'x' }, expiresMs: Number(process.argv[4]) }); won++; }
  catch (error) { if (error.code === 'ledger_busy') { i--; continue; } if (error.code !== 'budget_exceeded') process.exit(3); }
}
process.stdout.write(String(won));`;
    const sibling = chain => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), '-e', STEP,
        path.join(__dirname, '..', 'lib', 'ledger.js'), dir, JSON.stringify(chain), String(expires)], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', data => { out += data; });
      child.on('error', reject);
      child.on('close', status => status === 0 ? resolve(Number(out)) : reject(new Error(`sibling exited ${status}`)));
    });
    const wins = await Promise.all([sibling(['seam-root', 'seam-a']), sibling(['seam-root', 'seam-b']), sibling(['seam-root', 'seam-a']), sibling(['seam-root', 'seam-b'])]);
    assert.equal(wins.reduce((sum, won) => sum + won, 0), 5, JSON.stringify(wins));
    assert.equal(ledger.show(db, 'seam-root').units.usd.held, dollar);
    assert.ok(ledger.show(db, 'seam-a').units.usd.held <= 0.8 * dollar && ledger.show(db, 'seam-b').units.usd.held <= 0.8 * dollar);
    ok('ledger: the seam cases: a $0.50 child admits two $0.20 holds; two racing $0.80 siblings under $1.00 admit five in total');

    // Review fixes (Codex, 16 Dec): a removed scope's ID is retired; the chain is copied before use; seconds
    // parse exactly; totals of uncapped units stay in the safe range.
    ledger.addScope(db, { id: 'retire-me', caps: { tokens: 10 }, untilMs: until });
    ledger.settle(db, ledger.reserve(db, { chain: ['retire-me'], amounts: { tokens: 10 }, ctx: { run_id: 'q' }, expiresMs: expires }).reservation_id, { tokens: 10 });
    ledger.removeScope(db, 'retire-me');
    code('scope_id_retired', () => ledger.addScope(db, { id: 'retire-me', caps: { tokens: 1 }, untilMs: until }));
    ledger.addScope(db, { id: 'iter-parent', caps: { tokens: 0 }, untilMs: until });
    ledger.addScope(db, { id: 'iter-child', parent: 'iter-parent', untilMs: until - DAY });
    const tricky = ['iter-parent', 'iter-child'];
    tricky[Symbol.iterator] = function* () { yield 'iter-child'; };
    code('budget_exceeded', () => ledger.reserve(db, { chain: tricky, amounts: { tokens: 1 }, ctx: { run_id: 'q' }, expiresMs: expires }));
    assert.equal(ledger.show(db, 'iter-child').units.tokens, undefined);
    ledger.addScope(db, { id: 'huge', untilMs: until });
    ledger.reserve(db, { chain: ['huge'], amounts: { frames: Number.MAX_SAFE_INTEGER - 1 }, ctx: { run_id: 'q' }, expiresMs: expires });
    code('ledger_overflow', () => ledger.reserve(db, { chain: ['huge'], amounts: { frames: 2 }, ctx: { run_id: 'q' }, expiresMs: expires }));
    assert.equal(parseAmount('seconds', '9007199254740.001'), 9007199254740001);
    assert.equal(parseAmount('seconds', '0.5m'), 30000);
    assert.throws(() => parseAmount('seconds', '9007199254740.992'));
    assert.throws(() => parseAmount('seconds', '1.5ms'));
    ok('ledger: removed scope IDs are retired, the chain is copied before use, uncapped totals stay safe, seconds parse exactly');

    // A busy ledger refuses within the busy wait instead of hanging.
    const holder = ledger.open(dir);
    holder.exec('BEGIN IMMEDIATE');
    const started = Date.now();
    try {
      code('ledger_busy', () => ledger.reserve(db, { chain: a, amounts: { tokens: 1 }, ctx: { run_id: 'busy' }, expiresMs: expires }));
    } finally { holder.exec('ROLLBACK'); holder.close(); }
    // The busy wait is 5 s. Slow CI runners add several seconds around it, so CI gets a wider limit; the
    // point is that the reservation refuses instead of waiting forever on a lock that is never released.
    const waited = Date.now() - started;
    assert.ok(waited >= 4000 && waited < (process.env.CI ? 30000 : 6500), `busy refusal took ${waited} ms`);
    ok('ledger: a reservation refuses with ledger_busy when the ledger stays locked, within the busy wait');

    // CLI parsing and the owner-only commands.
    assert.equal(parseAmount('usd', '0.25'), 250000000);
    assert.equal(parseAmount('usd', '$5'), 5e9);
    assert.equal(parseAmount('seconds', '2h'), 7200000);
    assert.equal(parseAmount('seconds', '90'), 90000);
    assert.throws(() => parseAmount('usd', '0.1234567891'));
    assert.throws(() => parseAmount('usd', '9007200'));
    assert.throws(() => parseAmount('watts', '1'));
    assert.equal(parseDate('2027-01-31'), Date.parse('2027-01-31T00:00:00Z'));
    assert.equal(parseDate('2027-01-31T18:00:00+01:00'), Date.parse('2027-01-31T17:00:00Z'));
    assert.throws(() => parseDate('2027-02-30'));
    assert.throws(() => parseDate('2027-01-31T18:00:00'));
    const said = [];
    await runBudget(['scope', 'add', 'cli-root', '--until', new Date(until).toISOString(), '--cap', 'usd=2.5', '--cap', 'seconds=10m'], line => said.push(line));
    assert.match(said.join('\n'), /usd: cap \$2\.5, spent \$0\.00/);
    assert.match(said.join('\n'), /seconds: cap 600 s/);
    said.length = 0;
    await runBudget(['show', 'cli-root', '--json'], line => said.push(line));
    assert.equal(JSON.parse(said[0]).units.usd.cap, 2.5e9);
    await assert.rejects(runBudget(['scope', 'add', 'x', '--until', '2027-01-31', '--bogus', '1']), /Unknown option --bogus/);
    for (const bad of ['2027-13-01', '2027-01-32', '2027-02-30T00:00:00Z', '2027-13-01T00:00+01:00']) {
      assert.throws(() => parseDate(bad), /^Error: Dates look like/);
    }
    said.length = 0;
    await runBudget(['scope', 'add', 'cli-large', '--until', new Date(until).toISOString(), '--cap', 'usd=9007199.254740990'], line => said.push(line));
    assert.match(said.join('\n'), /usd: cap \$9007199\.25474099,/);
    ok('spar budget refuses dates that do not exist and displays large usd amounts exactly');
    process.env.SPAR_RUN_MARKER = 'anything';
    try { await assert.rejects(runBudget(['list']), /cannot be used from inside a spar run/); }
    finally { delete process.env.SPAR_RUN_MARKER; }
    ok('spar budget: exact usd and seconds parsing, dates with offsets, and refusal whenever a run marker is set');

    // The real command, through bin/spar.js.
    const env = { ...process.env, SPAR_LEDGER_DIR: dir };
    const listed = spawnSync(process.execPath, [BIN, 'budget', 'list', '--json'], { encoding: 'utf8', env, timeout: 60000 });
    assert.equal(listed.status, 0, listed.stderr);
    assert.ok(JSON.parse(listed.stdout.slice(listed.stdout.indexOf('['))).some(scope => scope.id === 'cli-root'));
    const marked = spawnSync(process.execPath, [BIN, 'budget', 'list'], { encoding: 'utf8', env: { ...env, SPAR_RUN_MARKER: '' }, timeout: 60000 });
    assert.notEqual(marked.status, 0);
    assert.match(marked.stdout + marked.stderr, /cannot be used from inside a spar run/);
    ok('spar budget runs from the spar command and refuses inside a run');
  } finally {
    db.close();
    if (previous === undefined) delete process.env.SPAR_LEDGER_DIR;
    else process.env.SPAR_LEDGER_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
};

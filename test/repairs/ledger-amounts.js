'use strict';
let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ledger = require('../../lib/ledger.js');

const NOW = 1000000;
const UNTIL = NOW + 10000000;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
const db = ledger.open(dir);

function expectThrow(fn, code) {
  let err;
  try { fn(); } catch (e) { err = e; }
  assert.ok(err, `expected ${code}`);
  assert.equal(err.code, code);
  return err;
}

// Valid parent, going all the way through addScope.
const parent = ledger.addScope(db, { id: 'live', caps: { usd: 5000000000, seconds: 60000 }, untilMs: UNTIL }, NOW);
assert.equal(parent.id, 'live');
assert.equal(parent.units.usd.cap, 5000000000);
assert.equal(parent.units.seconds.cap, 60000);

// USD child above parent: human dollars, no raw nanodollars.
let err = expectThrow(() => ledger.addScope(db, { id: 'live-bad', parent: 'live', caps: { usd: 6000000000 }, untilMs: UNTIL }, NOW), 'cap_above_parent');
assert.ok(err.message.includes('$6.00'), err.message);
assert.ok(err.message.includes('$5.00'), err.message);
assert.ok(!err.message.includes('6000000000'), err.message);
assert.ok(!err.message.includes('5000000000'), err.message);

// Seconds child above parent: human durations, no raw milliseconds.
err = expectThrow(() => ledger.addScope(db, { id: 'live-sec', parent: 'live', caps: { seconds: 90000 }, untilMs: UNTIL }, NOW), 'cap_above_parent');
assert.ok(err.message.includes('90 s'), err.message);
assert.ok(err.message.includes('60 s'), err.message);
assert.ok(!err.message.includes('90000'), err.message);
assert.ok(!err.message.includes('60000'), err.message);

 // Reserve above cap: formatted message, raw error fields.
err = expectThrow(() => ledger.reserve(db, { chain: ['live'], amounts: { usd: 6000000000 }, expiresMs: UNTIL }, NOW), 'budget_exceeded');
assert.ok(err.message.includes('($5.00; $0.00 used, $6.00 needed)'), err.message);
assert.ok(!err.message.includes('6000000000'), err.message);
assert.ok(!err.message.includes('5000000000'), err.message);
assert.equal(err.cap, 5000000000);
assert.equal(err.used, 0);
assert.equal(err.needed, 6000000000);

// formatAmount is exported from lib/ledger.js.
assert.equal(typeof ledger.formatAmount, 'function');
assert.equal(ledger.formatAmount('usd', 6000000000), '$6.00');
assert.equal(ledger.formatAmount('usd', 0), '$0.00');
assert.equal(ledger.formatAmount('seconds', 90000), '90 s');
assert.equal(ledger.formatAmount('tokens', 42), '42');
assert.equal(ledger.formatAmount('usd', null), 'no cap');

// cap_below_child: lowering a parent below its child shows human units.
ledger.addScope(db, { id: 'parent2', caps: { usd: 5000000000, seconds: 60000, tokens: 100 }, untilMs: UNTIL }, NOW);
ledger.addScope(db, { id: 'child2', parent: 'parent2', caps: { usd: 4000000000, seconds: 30000 }, untilMs: UNTIL }, NOW);
err = expectThrow(() => ledger.editScope(db, { id: 'parent2', setCaps: { usd: 3000000000 } }, NOW), 'cap_below_child');
assert.ok(err.message.includes('$3.00'), err.message);
assert.ok(err.message.includes('$4.00'), err.message);
assert.ok(!err.message.includes('3000000000'), err.message);
assert.ok(!err.message.includes('4000000000'), err.message);
err = expectThrow(() => ledger.editScope(db, { id: 'parent2', setCaps: { seconds: 20000 } }, NOW), 'cap_below_child');
assert.ok(err.message.includes('20 s'), err.message);
assert.ok(err.message.includes('30 s'), err.message);
assert.ok(!err.message.includes('20000'), err.message);
assert.ok(!err.message.includes('30000'), err.message);

// budget_exceeded with no amount for the capped unit: already over the lowered cap.
ledger.addScope(db, { id: 'over', caps: { usd: 5000000000, tokens: 10 }, untilMs: UNTIL }, NOW);
ledger.reserve(db, { chain: ['over'], amounts: { usd: 4000000000 }, expiresMs: UNTIL }, NOW);
ledger.editScope(db, { id: 'over', setCaps: { usd: 3000000000 } }, NOW);
err = expectThrow(() => ledger.reserve(db, { chain: ['over'], amounts: { tokens: 1 }, expiresMs: UNTIL }, NOW), 'budget_exceeded');
assert.ok(err.message.includes('($3.00; $4.00 used)'), err.message);
assert.ok(!err.message.includes('3000000000'), err.message);
assert.ok(!err.message.includes('4000000000'), err.message);
assert.equal(err.cap, 3000000000);
assert.equal(err.used, 4000000000);
assert.equal(err.needed, 0);

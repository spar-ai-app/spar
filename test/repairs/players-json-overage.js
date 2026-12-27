'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-players-json-overage-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
if (process.platform !== 'win32') fs.chmodSync(home, 0o700);

const { AGENTS } = require('../../lib/agents');
const { runPlayers } = require('../../lib/players');
const { claudeAccount, createUsage } = require('../../lib/usage');
const { createOverage } = require('../../lib/overage');
const fixture = require('../fixtures/player-usage.json');

const binDir = path.join(home, 'bin');
fs.mkdirSync(binDir, { mode: 0o700 });
for (const bin of new Set(Object.values(AGENTS).map(agent => agent.bin).filter(Boolean))) {
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, bin + '.exe'), 'MZ');
  } else {
    const file = path.join(binDir, bin);
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(file, 0o755);
  }
}
process.env.PATH = binDir + path.delimiter + (process.env.PATH || '');

for (const agent of Object.values(AGENTS)) {
  agent.signedIn = () => Promise.resolve(true);
}

const accountKey = createHash('sha256').update(fixture.signIn.orgId).digest('hex');

async function main() {
  const usage = () => createUsage({ home });
  assert.equal(usage().paidOverage('claude'), null);
  claudeAccount('claude', fixture.signIn);
  assert.deepEqual(usage().paidOverage('claude'), { on: false, amount: null, spent: null });
  usage().allowOverage('claude', true, 5e9);
  assert.deepEqual(usage().paidOverage('claude'), { on: true, amount: 5, spent: 0 });
  createOverage({ home }).settle(accountKey, 'claude', null, 1.25e9);
  assert.deepEqual(usage().paidOverage('claude'), { on: true, amount: 5, spent: 1.25 });
  createOverage({ home }).settle(accountKey, 'claude', null, undefined);
  assert.deepEqual(usage().paidOverage('claude'), { on: true, amount: 5, spent: null });
  usage().allowOverage('claude', true, 5e9);
  createOverage({ home }).settle(accountKey, 'claude', null, 1.25e9);
  assert.deepEqual(usage().paidOverage('claude'), { on: true, amount: 5, spent: 1.25 });
  claudeAccount('claude', { ...fixture.signIn, orgId: 'another-org-id' });
  assert.deepEqual(usage().paidOverage('claude'), { on: false, amount: null, spent: null });
  assert.equal(usage().paidOverage('codex'), null);
  claudeAccount('claude', fixture.signIn);
  assert.deepEqual(usage().paidOverage('claude'), { on: true, amount: 5, spent: 1.25 });

  const jsonLines = [];
  await runPlayers(['list', '--json'], line => { jsonLines.push(line); });
  assert.equal(jsonLines.length, 1);
  const payload = JSON.parse(jsonLines[0]);
  assert.ok(Array.isArray(payload.players));
  for (const player of payload.players) {
    assert.equal(Object.prototype.hasOwnProperty.call(player, 'paid_overage'), true);
  }
  const claudeRow = payload.players.find(player => player.id === 'claude');
  assert.ok(claudeRow);
  assert.deepEqual(claudeRow.paid_overage, { on: true, amount: 5, spent: 1.25 });

  const textLinesBefore = [];
  await runPlayers(['list'], line => { textLinesBefore.push(line); });
  await runPlayers(['list', '--json'], () => {});
  const textLines = [];
  await runPlayers(['list'], line => { textLines.push(line); });
  const wantedLine = line => line.startsWith('claude |') || line.startsWith('codex |');
  assert.deepEqual(textLines.filter(wantedLine), textLinesBefore.filter(wantedLine));
  assert.ok(textLines.length > 0);
  for (const line of textLines) assert.equal(line.includes('paid_overage'), false);
  assert.ok(textLines.some(line => line.includes('paid extra usage on: $1.25 of $5.00 used')));
  const previousSignedIn = AGENTS.claude.signedIn;
  AGENTS.claude.signedIn = () => Promise.resolve(false);
  try {
    const unsignedJsonLines = [];
    await runPlayers(['list', '--json'], line => { unsignedJsonLines.push(line); });
    const unsignedPayload = JSON.parse(unsignedJsonLines[0]);
    const unsignedClaudeRow = unsignedPayload.players.find(player => player.id === 'claude');
    assert.ok(unsignedClaudeRow);
    assert.equal(unsignedClaudeRow.paid_overage, null);
  } finally {
    AGENTS.claude.signedIn = previousSignedIn;
  }

  fs.writeFileSync(path.join(home, '.spar', 'overage.json'), '{ damaged');
  assert.throws(() => usage().paidOverage('claude'));

  const damagedJsonLines = [];
  await runPlayers(['list', '--json'], line => { damagedJsonLines.push(line); });
  assert.equal(damagedJsonLines.length, 1);
  const damagedPayload = JSON.parse(damagedJsonLines[0]);
  const damagedClaudeRow = damagedPayload.players.find(player => player.id === 'claude');
  assert.ok(damagedClaudeRow);
  assert.equal(damagedClaudeRow.paid_overage, null);

  const damagedTextLines = [];
  try {
    await runPlayers(['list'], line => { damagedTextLines.push(line); });
  } catch { /* A damaged record may stop a text line. */ }
  for (const line of damagedTextLines) assert.equal(line.includes('paid_overage'), false);

  fs.rmSync(home, { recursive: true, force: true });
  console.log('ok players json overage');
}

main().then(() => process.exit(0), error => {
  process.nextTick(() => { throw error; });
});

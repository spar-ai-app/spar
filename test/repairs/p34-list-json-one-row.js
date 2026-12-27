'use strict';
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-p34-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
if (process.platform !== 'win32') fs.chmodSync(home, 0o700);

const { AGENTS } = require('../../lib/agents');
const { runPlayers } = require('../../lib/players');

const binDir = path.join(home, 'bin');
fs.mkdirSync(binDir, { mode: 0o700 });
for (const bin of new Set(Object.values(AGENTS).map(agent => agent.bin).filter(Boolean))) {
  if (process.platform === 'win32') {
    // Never started here. spar refuses a hand-written .cmd before it asks for the sign-in.
    fs.writeFileSync(path.join(binDir, bin + '.exe'), 'MZ');
  } else {
    const file = path.join(binDir, bin);
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(file, 0o755);
  }
}
process.env.PATH = binDir + path.delimiter + (process.env.PATH || '');

const boom = 'boom ' + home + ' /secret/path';
for (const agent of Object.values(AGENTS)) {
  agent.signedIn = () => Promise.reject(new Error(boom));
}

const reason = 'The sign-in of this player cannot be checked. Run spar players list for details.';

async function main() {
  let textError = null;
  try {
    await runPlayers(['list'], () => {});
  } catch (error) {
    textError = error;
  }
  assert.ok(textError);

  const lines = [];
  let jsonError = null;
  try {
    await runPlayers(['list', '--json'], line => { lines.push(line); });
  } catch (error) {
    jsonError = error;
  }
  assert.ifError(jsonError);
  assert.equal(lines.length, 1);
  const payload = JSON.parse(lines[0]);
  assert.equal(payload.version, 1);
  assert.ok(Array.isArray(payload.players));

  const seen = new Set();
  for (const player of payload.players) {
    if (player.kind !== 'subscription') continue;
    assert.equal(seen.has(player.id), false);
    seen.add(player.id);
    assert.notEqual(player.state, 'ready');
    assert.equal(player.reason, reason);
    assert.equal(player.reason.includes(home), false);
    assert.equal(JSON.stringify(player).includes(boom), false);
    assert.equal(JSON.stringify(player).includes('/secret/path'), false);
  }
  assert.ok(seen.size > 0);
}

main().then(() => process.exit(0), error => {
  process.nextTick(() => { throw error; });
});

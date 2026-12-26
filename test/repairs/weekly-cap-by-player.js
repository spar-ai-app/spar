'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SPAR = path.join(__dirname, '..', '..', 'bin', 'spar.js');
const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-cap-player-'));
try {
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const cap = path.join(home, '.spar', 'weekly-cap');
  const setCap = (value, player) => {
    const env = { ...process.env, SPAR_TEST_DISABLE_API_KEYCHAIN: '1' };
    delete env.SPAR_PLAYER;
    if (player) env.SPAR_PLAYER = player;
    return spawnSync(process.execPath, [SPAR, 'players', 'weekly-cap', value], { env, cwd: home, encoding: 'utf8', timeout: 30000 });
  };
  const owner = setCap('50');
  assert.equal(owner.status, 0, owner.stderr);
  const player = setCap('90', 'claude');
  assert.notEqual(player.status, 0, 'a player raised the cap');
  assert.match(player.stderr, /Only the owner can change the weekly cap\./);
  assert.equal(fs.readFileSync(cap, 'utf8'), '50\n');
  const again = setCap('90');
  assert.equal(again.status, 0, again.stderr);
  assert.equal(fs.readFileSync(cap, 'utf8'), '90\n');
} finally {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
}

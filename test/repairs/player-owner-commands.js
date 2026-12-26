'use strict';
let sqlite;
try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const prevHome = process.env.HOME;
const prevUserProfile = process.env.USERPROFILE;
const prevHubDir = process.env.SPAR_HUB_DIR;
const prevPlayer = process.env.SPAR_PLAYER;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lq-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
delete process.env.SPAR_HUB_DIR;
delete process.env.SPAR_PLAYER;
fs.mkdirSync(path.join(home, '.spar'), { recursive: true });

const { runOwner } = require('../../lib/hub/run-owner.js');
const { runRemote } = require('../../lib/remote/cli.js');
const { openHub } = require('../../lib/hub/store.js');

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out.sort();
}

function settingKey(key) {
  const db = openHub();
  try {
    const row = db.prepare('SELECT key FROM connector_run_settings WHERE key = ?').get(key);
    return row == null ? undefined : row.key;
  } finally {
    db.close();
  }
}

function ownerOnly(fn) {
  assert.throws(fn, (err) => err instanceof Error && err.message === 'Only the owner can change run settings.');
}

const logs = [];
const origLog = console.log;
console.log = (...args) => { logs.push(args.map(String).join(' ')); };

(async () => {
try {
  assert.equal(runOwner(['pause']), 0);
  assert.equal(runOwner(['approval', 'on']), 0);
  assert.equal(settingKey('paused'), 'paused');
  assert.equal(settingKey('approval'), 'approval');

  process.env.SPAR_PLAYER = '1';
  ownerOnly(() => runOwner(['resume']));
  assert.equal(settingKey('paused'), 'paused');

  ownerOnly(() => runOwner(['approval', 'off']));
  assert.equal(settingKey('approval'), 'approval');

  delete process.env.SPAR_PLAYER;
  logs.length = 0;
  assert.equal(runOwner(['resume']), 0);
  assert.equal(logs.includes('Connector run settings updated.'), true);
  assert.equal(settingKey('paused'), undefined);

  process.env.SPAR_PLAYER = '1';
  assert.equal(runOwner(['status']), 0);
  assert.equal(runOwner(['audit']), 0);
  const beforeRemote = listFiles(home);
  await assert.rejects(() => runRemote(['init']), (err) => err instanceof Error && err.message === 'Only the owner can change remote access.');
  assert.deepEqual(listFiles(home), beforeRemote);
} finally {
  console.log = origLog;
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = prevUserProfile;
  if (prevHubDir === undefined) delete process.env.SPAR_HUB_DIR;
  else process.env.SPAR_HUB_DIR = prevHubDir;
  if (prevPlayer === undefined) delete process.env.SPAR_PLAYER;
  else process.env.SPAR_PLAYER = prevPlayer;
}
})();

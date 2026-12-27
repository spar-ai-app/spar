'use strict';
let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }
// Release on arrival: only newly imported messages are released when standing is on.
// Previously imported messages stay held, and re-imports change nothing.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standing-arrivals-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
delete process.env.SPAR_HUB_DIR;
delete process.env.SPAR_PLAYER;

const { openHub, addAccount, grant } = require('../../lib/hub/store');
const standing = require('../../lib/hub/standing');
const { importCanonical } = require('../../lib/hub/import');
const { runHub } = require('../../lib/hub/cli');

const hubDir = path.join(home, 'hub');
process.env.SPAR_HUB_DIR = hubDir;

function states(db) {
  const rows = db.prepare('SELECT * FROM messages').all();
  return Object.fromEntries(rows.map((m) => [
    m.native_id,
    Boolean(db.prepare(
      "SELECT 1 FROM history_trust WHERE message_id = ? AND trust = 'released'"
    ).get(m.id)),
  ]));
}

function load(db, name, chat, texts, extra = {}) {
  const file = name === 'websync.jsonl' ? path.join(home, '.spar', 'websync', '.run-made-up', name) : path.join(home, name); fs.mkdirSync(path.dirname(file), { recursive: true });
  const records = [
    { type: 'account', id: 'owner', provider: 'claude', label: 'Mine' },
    { type: 'conversation', id: chat, title: 'Made-up chat' },
    {
      type: 'segment',
      id: chat + '-piece',
      conversation_id: chat,
      provider_account_id: 'owner',
      native_id: chat,
      ...extra,
    },
    ...texts.map((text, index) => ({
      type: 'message',
      id: chat + '-' + index,
      segment_id: chat + '-piece',
      position: index,
      native_id: chat + '-' + index,
      role: 'user',
      content: text,
    })),
  ];
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r) + '\n').join(''));
  const result = importCanonical(db, file);
  assert.equal(result.status, 'completed');
}

async function main() {
  let hub = openHub(hubDir);
  let db = hub;

  // 1. Everything off.
  load(db, 'websync.jsonl', 'early', ['one', 'two']);
  let current = states(db);
  assert.equal(current['early-0'], false);
  assert.equal(current['early-1'], false);

  // 2. Standing on: unchanged re-import releases nothing; only the new message is released.
  standing.set(db, 'claude-web', true);
  load(db, 'websync.jsonl', 'early', ['one', 'two']);
  current = states(db);
  assert.equal(current['early-0'], false);
  assert.equal(current['early-1'], false);

  load(db, 'websync.jsonl', 'early', ['one', 'two', 'three']);
  current = states(db);
  assert.equal(current['early-0'], false);
  assert.equal(current['early-1'], false);
  assert.equal(current['early-2'], true);

  // 3. A fresh web-sync arrival is released.
  load(db, 'websync.jsonl', 'fresh', ['one']);
  current = states(db);
  assert.equal(current['fresh-0'], true);

  // 4. An export stays held.
  load(db, 'export.jsonl', 'archive', ['one', 'two'], { imported_from: 'provider-export' });
  current = states(db);
  assert.equal(current['archive-0'], false);
  assert.equal(current['archive-1'], false);

  // 5. Claude Code capture.
  const config = path.join(home, 'code');
  const captureFile = path.join(
    config,
    'projects',
    'made-up',
    '11111111-1111-4111-8111-111111111111.jsonl'
  );
  fs.mkdirSync(path.dirname(captureFile), { recursive: true });

  function captureLine(uuid, content) {
    return JSON.stringify({
      type: 'user',
      uuid,
      sessionId: '11111111-1111-4111-8111-111111111111',
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: home,
      parentUuid: null,
      message: { role: 'user', content },
    }) + '\n';
  }

  fs.writeFileSync(captureFile, captureLine('u1', 'first'));
  grant(db, addAccount(db, 'claude-code', 'Coder'), null);
  hub.close();
  await runHub(['history', 'capture', 'claude-code', '--as', 'Coder', '--config-dir', config], () => {});
  hub = openHub(hubDir);
  db = hub;
  current = states(db);
  assert.equal(current['u1'], false);

  standing.set(db, 'claude-code-capture', true);
  fs.appendFileSync(captureFile, captureLine('u2', 'second'));
  hub.close();
  await runHub(['history', 'capture', 'claude-code', '--as', 'Coder', '--config-dir', config], () => {});
  hub = openHub(hubDir);
  db = hub;
  current = states(db);
  assert.equal(current['u1'], false);
  assert.equal(current['u2'], true);

  const beforeRepeat = states(db);
  hub.close();
  await runHub(['history', 'capture', 'claude-code', '--as', 'Coder', '--config-dir', config], () => {});
  hub = openHub(hubDir);
  db = hub;
  assert.deepEqual(states(db), beforeRepeat);

  // 6. No messages dropped; no history_arrival rows.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 8);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM history_arrival').get().n, 0);

  hub.close();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

'use strict';
let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }
// Release on arrival: only newly imported messages are released when standing is on.
// Previously imported messages stay held, and re-imports change nothing.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standing-before-yes-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
delete process.env.SPAR_HUB_DIR;
delete process.env.SPAR_PLAYER;

const { openHub, addAccount, grant, transaction } = require('../../lib/hub/store');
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
  const d = new Date().toISOString();
  const account = addAccount(db, 'codex', 'Coder');

  standing.set(db, 'claude-web', true);

  db.prepare("INSERT INTO conversations VALUES ('c1',NULL,'Made-up',?,?)").run(d, d);
  db.prepare("INSERT INTO conversation_segments VALUES ('s1','c1',?,'n1',NULL,'/made-up/one.jsonl',?,NULL)").run(account, d);
  db.prepare("INSERT INTO messages VALUES ('early','s1','early',0,'user','early text',NULL,?,NULL,NULL)").run(d);
  db.prepare("UPDATE history_revision SET capture_run = 'run-1' WHERE message_id = 'early'").run();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM history_arrival').get().n, 1);

  standing.set(db, 'codex-capture', true);
  db.prepare("INSERT INTO messages VALUES ('later','s1','later',1,'user','later text',NULL,?,NULL,NULL)").run(d);
  db.prepare("UPDATE history_revision SET capture_run = 'run-1' WHERE message_id = 'later'").run();

  db.prepare("INSERT INTO import_runs VALUES ('run-1','codex','made-up','',?,?, 'completed','{}','[]')").run(d, d);
  standing.recover(db);
  let result = states(db);
  assert.equal(result.early, false);
  assert.equal(result.later, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM history_arrival').get().n, 0);

  load(db, 'archive.jsonl', 'archive', ['one'], { imported_from: 'claude-web' });
  assert.equal(states(db)['archive-0'], false);

  load(db, 'websync.jsonl', 'web', ['one']);
  assert.equal(states(db)['web-0'], true);

  process.env.SPAR_PLAYER = '1';
  try {
    load(db, 'websync.jsonl', 'player', ['one']);
  } finally {
    delete process.env.SPAR_PLAYER;
  }
  assert.equal(states(db)['player-0'], false);

  // d2. A rename keeps what was readable.
  transaction(db, () => {
    db.prepare("UPDATE conversations SET title = 'Another made-up name' WHERE id = (SELECT s.conversation_id FROM messages m JOIN conversation_segments s ON s.id = m.segment_id WHERE m.native_id = 'web-0')").run();
  });
  assert.equal(states(db)['web-0'], true, 'A rename should keep a released message released');

  // d3. New text from anywhere but the web sync's file is held.
  transaction(db, () => {
    db.prepare("UPDATE messages SET content = 'changed elsewhere' WHERE native_id = 'web-0'").run();
  });
  assert.equal(states(db)['web-0'], false, 'New text outside the web sync should hold the message');

  // d4. A rename and new text in one transaction, in both orders, are held.
  load(db, 'websync.jsonl', 'web2', ['one']);
  load(db, 'websync.jsonl', 'web3', ['one']);
  assert.equal(states(db)['web2-0'], true, 'web2-0 should start released');
  assert.equal(states(db)['web3-0'], true, 'web3-0 should start released');
  transaction(db, () => {
    db.prepare("UPDATE conversations SET title = 'Another made-up name' WHERE id = (SELECT s.conversation_id FROM messages m JOIN conversation_segments s ON s.id = m.segment_id WHERE m.native_id = 'web2-0')").run();
    db.prepare("UPDATE messages SET content = 'changed elsewhere' WHERE native_id = 'web2-0'").run();
  });
  transaction(db, () => {
    db.prepare("UPDATE messages SET content = 'changed elsewhere' WHERE native_id = 'web3-0'").run();
    db.prepare("UPDATE conversations SET title = 'Another made-up name' WHERE id = (SELECT s.conversation_id FROM messages m JOIN conversation_segments s ON s.id = m.segment_id WHERE m.native_id = 'web3-0')").run();
  });
  assert.equal(states(db)['web2-0'], false, 'A rename followed by new text in one transaction should hold the message');
  assert.equal(states(db)['web3-0'], false, 'New text followed by a rename in one transaction should hold the message');

  load(db, path.join('download', 'websync.jsonl'), 'fake', ['one']);
  assert.equal(states(db)['fake-0'], false, 'A websync.jsonl outside the web sync private folder should be held');
  load(db, path.join('.run-fake', 'websync.jsonl'), 'fake2', ['one']);
  assert.equal(states(db)['fake2-0'], false, 'A websync.jsonl in a look-alike .run folder should be held');

  standing.set(db, 'codex-capture', false);
  db.prepare("INSERT INTO messages VALUES ('same','s1','same',3,'user','old text',NULL,?,NULL,NULL)").run(d);
  db.prepare("UPDATE history_revision SET capture_run = 'run-3' WHERE message_id = 'same'").run();
  standing.set(db, 'codex-capture', true);
  transaction(db, () => {
    db.prepare("UPDATE messages SET content = 'new text' WHERE id = 'same'").run();
    db.prepare("UPDATE history_revision SET capture_run = 'run-3' WHERE message_id = 'same'").run();
  });
  db.prepare("INSERT INTO import_runs VALUES ('run-3','codex','made-up','',?,?, 'completed','{}','[]')").run(d, d);
  standing.recover(db);
  assert.equal(states(db)['same'], true, 'New text after the yes should be released');

  db.prepare("INSERT INTO messages VALUES ('lost','s1','lost',2,'user','lost text',NULL,?,NULL,NULL)").run(d);
  db.prepare("UPDATE history_revision SET capture_run = 'run-2' WHERE message_id = 'lost'").run();
  standing.recover(db);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM history_arrival').get().n, 1);
  db.prepare('UPDATE history_arrival SET at = at - 90000').run();
  standing.recover(db);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM history_arrival').get().n, 0);
  assert.equal(states(db).lost, false);

  load(db, 'websync.jsonl', 'last', ['one']);
  assert.equal(states(db)['last-0'], true);
  for (const id of ['archive-0', 'player-0', 'fake-0', 'fake2-0']) {
    assert.equal(states(db)[id], false, 'a later web sync must not release them');
  }
  load(db, 'websync.jsonl', 'last', ['one', 'two']);
  assert.equal(states(db)['last-0'], true);
  assert.equal(states(db)['last-1'], true);
}

main().then(() => console.log('ok')).catch((err) => { console.error(err); process.exit(1); });

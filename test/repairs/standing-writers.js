'use strict';
let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standing-writers-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { openHub, addAccount, addProject, grant, transaction } = require('../../lib/hub/store');
const standing = require('../../lib/hub/standing');
const quarantine = require('../../lib/hub/quarantine');
const searchMessages = require('../../lib/hub/search').searchMessages;

let db;
let position = 0;
const date = '2026-01-01T00:00:00.000Z';

function add(db, id) {
  position++;
  db.prepare(
    `INSERT INTO messages VALUES (?, 's1', ?, ?, 'user', ?, NULL, ?, NULL, NULL)`,
  ).run(id, id, position, `text-${id}`, date);
}

function addContent(db, id, content) {
  position++;
  db.prepare(
    `INSERT INTO messages VALUES (?, 's1', ?, ?, 'user', ?, NULL, ?, NULL, NULL)`,
  ).run(id, id, position, content, date);
}

function released(db, id) {
  return Boolean(
    db.prepare("SELECT 1 FROM history_trust WHERE message_id = ? AND trust = 'released'").get(id),
  );
}

function queued(db, id) {
  return Boolean(
    db.prepare('SELECT 1 FROM history_arrival WHERE message_id = ?').get(id),
  );
}

try {
  const dir = path.join(home, 'hub');
  db = openHub(dir);
  assert.ok(
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'history_standing'")
      .get(),
  );
  const account = addAccount(db, 'claude', 'Mine');
  db.prepare('INSERT INTO conversations VALUES (?, NULL, ?, ?, ?)').run('c1', 'Title', date, date);
  db.prepare(
    'INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, created_at, imported_from) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('s1', 'c1', account, 'native-1', date, 'claude-code-capture');

  standing.set(db, 'claude-code-capture', true);
  transaction(db, () => add(db, 'm1'));
  assert.equal(released(db, 'm1'), true);
  assert.equal(queued(db, 'm1'), false);

  db.exec('BEGIN IMMEDIATE');
  add(db, 'm2');
  db.exec('COMMIT');
  assert.equal(released(db, 'm2'), false);
  assert.equal(queued(db, 'm2'), true);

  db.close();
  db = openHub(dir);
  assert.equal(released(db, 'm1'), true);
  assert.equal(released(db, 'm2'), true);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM history_arrival').get().count,
    0,
  );

  transaction(db, () =>
    db.prepare("UPDATE conversations SET title = 'New title' WHERE id = 'c1'").run(),
  );
  assert.equal(released(db, 'm1'), true);

  transaction(db, () => {
    db.prepare("UPDATE messages SET content = 'edited' WHERE id = 'm1'").run();
    quarantine.hold(db, 'c1');
  });
  assert.equal(released(db, 'm1'), false);
  assert.equal(released(db, 'm2'), false);

  db.close();
  db = openHub(dir);
  assert.equal(released(db, 'm1'), false);
  assert.equal(released(db, 'm2'), false);

  assert.throws(() =>
    transaction(db, () => {
      add(db, 'm3');
      throw new Error('boom');
    }),
  );
  assert.equal(queued(db, 'm3'), false);
  assert.equal(
    db.prepare('SELECT 1 FROM messages WHERE id = ?').get('m3'),
    undefined,
  );

  const project = addProject(db, 'Orchard');
  const reader = addAccount(db, 'codex', 'Reader');
  grant(db, reader, project);
  db.prepare('UPDATE conversations SET project_id = ? WHERE id = ?').run(project, 'c1');
  const searchIds = (options) => searchMessages(db, reader, 'lantern', options).map((row) => row.message_id).sort();
  standing.set(db, 'claude-code-capture', false);
  transaction(db, () => addContent(db, 'm-before', 'blue lantern'));
  assert.equal(released(db, 'm-before'), false);
  assert.deepEqual(searchIds({ releasedOnly: true, includeAttachments: false, limit: 10 }), []);
  standing.set(db, 'claude-code-capture', true);
  transaction(db, () => addContent(db, 'm-lantern-1', 'blue lantern'));
  transaction(db, () => addContent(db, 'm-lantern-2', 'blue lantern'));
  assert.deepEqual(searchIds({ releasedOnly: true, includeAttachments: false, limit: 10 }), ['m-lantern-1', 'm-lantern-2']);
  assert.deepEqual(searchIds({ releasedOnly: true, excludeLocalOnly: true, artifacts: false, includeAttachments: false, limit: 10 }), ['m-lantern-1', 'm-lantern-2']);
  standing.set(db, 'claude-code-capture', false);
  transaction(db, () => addContent(db, 'm-after-off', 'blue lantern'));
  assert.equal(released(db, 'm-after-off'), false);
  assert.deepEqual(searchIds({ releasedOnly: true, includeAttachments: false, limit: 10 }), ['m-lantern-1', 'm-lantern-2']);
  assert.deepEqual(searchIds({ releasedOnly: true, excludeLocalOnly: true, artifacts: false, includeAttachments: false, limit: 10 }), ['m-lantern-1', 'm-lantern-2']);
} finally {
  try {
    db?.close();
  } catch {}
  fs.rmSync(home, { recursive: true, force: true });
}

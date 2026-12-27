'use strict';
let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standing-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
let db;
try {
  const { openHub, addAccount, transaction } = require('../../lib/hub/store');
  const standing = require('../../lib/hub/standing');
  const quarantine = require('../../lib/hub/quarantine');
  db = openHub(path.join(home, 'hub'));
  standing.install(db);
  standing.install(db);
  const date = '2025-01-01T00:00:00.000Z';
  const claudeAccount = addAccount(db, 'claude', 'Mine');
  const chatgptAccount = addAccount(db, 'chatgpt', 'Mine too');
  const claudeConv = 'conv-claude';
  const chatgptConv = 'conv-chatgpt';
  const claudeSeg = 'seg-claude';
  const chatgptSeg = 'seg-chatgpt';
  db.prepare('INSERT INTO conversations VALUES (?, NULL, ?, ?, ?)').run(claudeConv, 'Claude', date, date);
  db.prepare('INSERT INTO conversations VALUES (?, NULL, ?, ?, ?)').run(chatgptConv, 'ChatGPT', date, date);
  db.prepare('INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, created_at, imported_from) VALUES (?, ?, ?, ?, ?, ?)').run(claudeSeg, claudeConv, claudeAccount, 'native-claude', date, 'claude-code-capture');
  db.prepare('INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, created_at, imported_from) VALUES (?, ?, ?, ?, ?, ?)').run(chatgptSeg, chatgptConv, chatgptAccount, 'native-chatgpt', date, 'chatgpt-web');
  let position = 0;
  function write(id, segment, run) {
    position++;
    transaction(db, () => {
      db.prepare(`INSERT INTO messages VALUES (?, ?, ?, ?, 'user', ?, NULL, ?, NULL, NULL)`).run(id, segment, id, position, 'hello ' + id, date);
      if (run) db.prepare('UPDATE history_revision SET capture_run = ? WHERE message_id = ?').run(run, id);
    });
  }
  function writeNoSettle(id, segment, run) {
    position++;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`INSERT INTO messages VALUES (?, ?, ?, ?, 'user', ?, NULL, ?, NULL, NULL)`).run(id, segment, id, position, 'hello ' + id, date);
      if (run) db.prepare('UPDATE history_revision SET capture_run = ? WHERE message_id = ?').run(run, id);
    } finally {
      db.exec('COMMIT');
    }
  }
  function released(id) {
    return db.prepare("SELECT 1 FROM history_trust WHERE message_id = ? AND trust = 'released'").get(id) !== undefined;
  }
  function queued(id) {
    return db.prepare('SELECT 1 FROM history_arrival WHERE message_id = ?').get(id) !== undefined;
  }
  function arrivalCount() {
    return db.prepare('SELECT COUNT(*) AS n FROM history_arrival').get().n;
  }
  // (a) everything off
  write('m-off', claudeSeg);
  assert.equal(released('m-off'), false);
  assert.equal(arrivalCount(), 0);
  // (b) enable claude-code-capture only
  standing.set(db, 'claude-code-capture', true);
  assert.equal(released('m-off'), false);
  write('m-claude', claudeSeg);
  assert.equal(released('m-claude'), true);
  write('m-chatgpt', chatgptSeg);
  assert.equal(released('m-chatgpt'), false);
  // (c) edit releases again
  transaction(db, () => {
    db.prepare("UPDATE messages SET content = 'edited' WHERE id = ?").run('m-claude');
  });
  assert.equal(released('m-claude'), true);
  // (d) sync capture stays held
  write('m-sync', claudeSeg, 'sync');
  assert.equal(released('m-sync'), false);
  // app capture counts as app-capture, not claude-code-capture
  write('m-app', claudeSeg, 'app');
  assert.equal(released('m-app'), false);
  standing.set(db, 'app-capture', true);
  write('m-app-2', claudeSeg, 'app');
  assert.equal(released('m-app-2'), true);
  standing.set(db, 'app-capture', false);
  // (f) turn off
  standing.set(db, 'claude-code-capture', false);
  write('m-off-again', claudeSeg);
  assert.equal(released('m-off-again'), false);
  assert.equal(released('m-claude'), true);
  // (g) invalid sources throw
  assert.throws(() => standing.set(db, 'export', true));
  assert.throws(() => standing.set(db, 'sync', true));
  assert.throws(() => standing.set(db, 'made-up', true));
  // (h) queued message is released under the old setting when turning off
  standing.set(db, 'claude-code-capture', true);
  writeNoSettle('m-queued', claudeSeg);
  assert.equal(queued('m-queued'), true);
  assert.equal(released('m-queued'), false);
  standing.set(db, 'claude-code-capture', false);
  assert.equal(released('m-queued'), true);
  assert.equal(arrivalCount(), 0);
  // (i) cancel removes queued message
  standing.set(db, 'claude-code-capture', true);
  writeNoSettle('m-cancel', claudeSeg);
  assert.equal(queued('m-cancel'), true);
  assert.equal(released('m-cancel'), false);
  standing.cancel(db, claudeConv);
  transaction(db, () => {});
  assert.equal(released('m-cancel'), false);
  assert.deepEqual(standing.list(db).filter((r) => r.standing).map((r) => r.source), ['claude-code-capture']);
  assert.deepEqual(standing.list(db).map((r) => r.source), [...standing.sources]);
  // (j) a rename does not release an older held message
  standing.set(db, 'claude-code-capture', false);
  write('m-old', claudeSeg);
  assert.equal(released('m-old'), false);
  standing.set(db, 'claude-code-capture', true);
  write('m-before-rename', claudeSeg);
  assert.equal(released('m-before-rename'), true);
  transaction(db, () => {
    db.prepare("UPDATE conversations SET title = 'Renamed' WHERE id = ?").run(claudeConv);
  });
  assert.equal(released('m-old'), false);
  assert.equal(released('m-before-rename'), true);
  // (k) quarantine holds survive a rename
  write('m-k', claudeSeg);
  assert.equal(released('m-k'), true);
  quarantine.hold(db, claudeConv);
  assert.equal(released('m-k'), false);
  transaction(db, () => {
    db.prepare("UPDATE conversations SET title = 'Renamed again' WHERE id = ?").run(claudeConv);
  });
  assert.equal(released('m-k'), false);
  assert.equal(released('m-claude'), false);
  // (l) attachments are held when their message is settled
  const attachmentColumns = db.prepare('PRAGMA table_info(attachments)').all();
  const attachmentValues = attachmentColumns.map((column) => {
    if (column.name === 'id') return "'file-1'";
    if (column.name === 'message_id') return "'m-claude'";
    if (column.name === 'kind') return "'file'";
    if (column.name === 'status') return "'present'";
    if (column.name === 'name') return "'note.txt'";
    if (!column.notnull || column.dflt_value !== null) return 'NULL';
    return column.name.endsWith('_at') ? `'${date}'` : "''";
  });
  db.prepare(`INSERT INTO attachments (${attachmentColumns.map((c) => c.name).join(', ')}) VALUES (${attachmentValues.join(', ')})`).run();
  transaction(db, () => {
    db.prepare("UPDATE messages SET content = 'edited with attachment' WHERE id = 'm-claude'").run();
  });
  assert.equal(released('m-claude'), true);
  assert.equal(db.prepare('SELECT released FROM attachment_trust WHERE attachment_id = ?').get('file-1').released, 0);
  db.prepare('UPDATE attachment_trust SET released = 1 WHERE attachment_id = ?').run('file-1');
  transaction(db, () => {
    db.prepare("UPDATE messages SET content = 'edited again' WHERE id = 'm-claude'").run();
  });
  assert.equal(released('m-claude'), true);
  assert.equal(db.prepare('SELECT released FROM attachment_trust WHERE attachment_id = ?').get('file-1').released, 0);
  // (m) a foreign name holds the chat
  db.prepare("INSERT INTO sync_versions (entity, identity, id, clock, device, deleted, origin) VALUES ('conversations','made-up',? ,1,'other-computer',0,'other-computer')").run(claudeConv);
  write('m-foreign', claudeSeg);
  assert.equal(released('m-foreign'), false);
  transaction(db, () => {
    db.prepare("UPDATE messages SET content = 'foreign edit' WHERE id = 'm-claude'").run();
  });
  assert.equal(released('m-claude'), false);
  db.prepare("DELETE FROM sync_versions WHERE entity = 'conversations' AND id = ?").run(claudeConv);
  db.prepare("INSERT INTO sync_versions (entity, identity, id, clock, device, deleted, origin) VALUES ('conversation_segments','made-up',? ,1,'other-computer',0,'other-computer')").run(claudeSeg);
  write('m-foreign-seg', claudeSeg);
  assert.equal(released('m-foreign-seg'), false);
  transaction(db, () => {
    db.prepare("UPDATE messages SET content = 'foreign segment edit' WHERE id = 'm-claude'").run();
  });
  assert.equal(released('m-claude'), false);
  db.prepare("DELETE FROM sync_versions WHERE entity = 'conversation_segments' AND id = ?").run(claudeSeg);
  write('m-after-foreign', claudeSeg);
  assert.equal(released('m-after-foreign'), true);
  // (m2) the chat and the piece come from this computer, but another computer wrote them last
  {
    const originRow = db.prepare('SELECT device FROM sync_config WHERE singleton = 1').get();
    const origin = originRow?.device ?? 'this-computer';
    if (origin === 'this-computer') {
      db.prepare("INSERT INTO local_sync_devices (device) VALUES ('this-computer')").run();
    }
    db.prepare("INSERT INTO sync_versions (entity, identity, id, clock, device, deleted, origin) VALUES ('conversations', 'made-up', ?, 1, 'other-computer', 0, ?)").run(claudeConv, origin);
    write('m-last-writer', claudeSeg);
    assert.equal(released('m-last-writer'), false);
    db.prepare("DELETE FROM sync_versions WHERE entity = 'conversations' AND id = ?").run(claudeConv);
    db.prepare("INSERT INTO sync_versions (entity, identity, id, clock, device, deleted, origin) VALUES ('conversation_segments', 'made-up', ?, 1, 'other-computer', 0, ?)").run(claudeSeg, origin);
    write('m-last-writer-seg', claudeSeg);
    assert.equal(released('m-last-writer-seg'), false);
    db.prepare("DELETE FROM sync_versions WHERE entity = 'conversation_segments' AND id = ?").run(claudeSeg);
    write('m-own-again', claudeSeg);
    assert.equal(released('m-own-again'), true);
  }
  // (n) a segment imported from a file stays held
  db.prepare("INSERT INTO history_standing VALUES ('export', 0)").run();
  db.prepare('INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, created_at, imported_from) VALUES (?, ?, ?, ?, ?, ?)').run('seg-export', claudeConv, claudeAccount, 'native-export', date, 'export.json');
  write('m-export', 'seg-export');
  assert.equal(released('m-export'), false);
  db.prepare("DELETE FROM history_standing WHERE source = 'export'").run();
} finally {
  if (db) db.close();
  fs.rmSync(home, { recursive: true, force: true });
}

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
delete process.env.SPAR_PLAYER;
let db;
try {
  const { openHub, addAccount, transaction } = require('../../lib/hub/store');
  const standing = require('../../lib/hub/standing');
  const quarantine = require('../../lib/hub/quarantine');
  db = openHub(path.join(home, 'hub'));
  standing.install(db);
  standing.install(db);
  const empty = new sqlite.DatabaseSync(':memory:');
  try {
    assert.equal(standing.watermark(empty), 0);
    empty.exec('CREATE TABLE history_arrival (seq INTEGER PRIMARY KEY)');
    assert.equal(standing.watermark(empty), 0);
  } finally {
    empty.close();
  }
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
  write('m-withdrawn', claudeSeg);
  db.exec("DELETE FROM history_trust WHERE message_id = 'm-withdrawn'");
  assert.equal(queued('m-withdrawn'), false, 'withdrawal must not queue a release');
  standing.set(db, 'app-capture', true);
  assert.equal(released('m-withdrawn'), false, 'withdrawal must persist');
  write('m-changed', claudeSeg);
  transaction(db, () => {
    db.exec("UPDATE conversations SET title = 'Marbles' WHERE id = 'conv-claude'");
    db.exec("UPDATE history_revision SET capture_run = 'app' WHERE message_id = 'm-changed'");
  });
  assert.equal(released('m-changed'), false, 'a different enabled capture cannot restore a release');
  standing.set(db, 'app-capture', false);
  write('m-segment', claudeSeg);
  assert.equal(released('m-segment'), true);
  transaction(db, () => db.prepare("UPDATE conversation_segments SET native_title = 'Brook' WHERE id = ?").run(claudeSeg));
  assert.equal(released('m-segment'), false, 'a segment change withdraws trust');
  assert.equal(queued('m-segment'), false);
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
  // (o) a ChatGPT web import named 'export' releases only from the web sync
  db.prepare('INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, created_at, imported_from) VALUES (?, ?, ?, ?, ?, ?)').run('seg-web-export', chatgptConv, chatgptAccount, 'native-web-export', date, 'provider-export');
  standing.set(db, 'chatgpt-web', true);
  const { importCanonical } = require('../../lib/hub/import');
  const run = path.join(home, '.spar', 'websync', '.run-x');
  fs.mkdirSync(run, { recursive: true });
  const syncFile = path.join(run, 'websync.jsonl');
  const external = path.join(home, 'websync.jsonl');
  db.prepare('INSERT INTO import_keys VALUES (?, ?, ?)').run('account', 'account-x', chatgptAccount);
  function importChat(file, id) {
    const records = [
      { type: 'conversation', id: 'chat-x', title: 'Pebbles' },
      { type: 'segment', id: 'piece-x', conversation_id: 'chat-x', provider_account_id: 'account-x',
        native_id: 'native-x', imported_from: 'provider-export' },
      { type: 'message', id, segment_id: 'piece-x', native_id: id, position: ++position, role: 'user', content: id },
    ];
    fs.writeFileSync(file, records.map(record => JSON.stringify(record)).join('\n') + '\n');
    assert.equal(importCanonical(db, file, null, true).counts.message, 1);
  }
  function watermark() {
    return db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'history_arrival'").get().seq;
  }
  function checkWebRelease() {
    assert.equal(released('m-web-export'), true);
    assert.equal(db.prepare("SELECT source FROM history_trust WHERE message_id = 'm-web-export'").get().source, 'chatgpt-web');
  }
  importChat(external, 'm-external');
  assert.equal(released('m-external'), false);
  writeNoSettle('m-unrelated', 'seg-web-export');
  db.prepare('INSERT INTO import_keys VALUES (?, ?, ?)').run('message', 'web-export-message-1', 'm-unrelated');
  db.prepare('INSERT INTO import_keys VALUES (?, ?, ?)').run('segment', 'web-export-segment', 'seg-web-export');
  writeNoSettle('m-labelled', chatgptSeg);
  importChat(syncFile, 'm-web-export');
  checkWebRelease();
  assert.equal(released('m-unrelated'), false);
  assert.equal(released('m-labelled'), false);
  function checkEntry(file, expected) {
    const fd = fs.openSync(file, 'r');
    try { assert.equal(standing.fromWebsync(file, fd), expected); }
    finally { fs.closeSync(fd); }
  }
  checkEntry(syncFile, true);
  checkEntry(external, false);
  fs.unlinkSync(syncFile);
  fs.symlinkSync(external, syncFile);
  checkEntry(syncFile, false);
  fs.unlinkSync(syncFile);
  fs.linkSync(external, syncFile);
  importChat(syncFile, 'm-hardlink');
  assert.equal(released('m-hardlink'), false, 'hard link');
  fs.unlinkSync(syncFile);
  const open = fs.openSync;
  let replaced = false;
  try {
    fs.openSync = function(file, flags, ...args) {
      const fd = open(file, flags, ...args);
      if (file === syncFile && flags === 'r' && !replaced) {
        replaced = true;
        fs.renameSync(file, path.join(run, 'previous'));
        fs.writeFileSync(file, '');
      }
      return fd;
    };
    importChat(syncFile, 'm-replaced');
  } finally {
    fs.openSync = open;
  }
  assert.equal(replaced, true);
  assert.equal(released('m-replaced'), false, 'replaced entry');
  fs.unlinkSync(syncFile);
  fs.mkdirSync(syncFile);
  const externalFd = fs.openSync(external, 'r');
  try { assert.equal(standing.fromWebsync(syncFile, externalFd), false); }
  finally { fs.closeSync(externalFd); }

  // Canonical imports reuse existing text. Exercise the edit and rename triggers directly.
  transaction(db, () => {
    const websyncAfter = watermark();
    db.exec("UPDATE messages SET content = 'new pebbles' WHERE id = 'm-web-export'");
    assert.equal(db.prepare("SELECT kept FROM history_arrival WHERE message_id = 'm-web-export'").get().kept, 0);
    standing.settle(db, { websyncAfter });
  });
  checkWebRelease();
  transaction(db, () => db.exec("UPDATE conversations SET title = 'Stones' WHERE id = 'chat-x'"));
  checkWebRelease();
  assert.equal(released('m-external'), false);
  transaction(db, () => db.exec("UPDATE messages SET content = 'ordinary edit' WHERE id = 'm-web-export'"));
  assert.equal(released('m-web-export'), false);
  standing.set(db, 'claude-web', true);
  db.exec("INSERT OR REPLACE INTO history_trust VALUES ('m-external', 'claude-web', 'released')");
  transaction(db, () => {
    const websyncAfter = watermark();
    db.exec("UPDATE conversations SET title = 'Rocks' WHERE id = 'chat-x'");
    assert.equal(db.prepare("SELECT kept_source FROM history_arrival WHERE message_id = 'm-external'").get().kept_source, 'claude-web');
    standing.settle(db, { websyncAfter });
  });
  assert.equal(released('m-external'), false);
  writeNoSettle('m-web-export-no-websync', 'seg-web-export');
  db.prepare('INSERT INTO import_keys VALUES (?, ?, ?)').run('message', 'web-export-message-2', 'm-web-export-no-websync');
  standing.settle(db);
  assert.equal(released('m-web-export-no-websync'), false);
  standing.set(db, 'chatgpt-web', false);
  const beforeOff = watermark();
  writeNoSettle('m-web-export-off', 'seg-web-export');
  db.prepare('INSERT INTO import_keys VALUES (?, ?, ?)').run('message', 'web-export-message-3', 'm-web-export-off');
  standing.settle(db, { websyncAfter: beforeOff });
  assert.equal(released('m-web-export-off'), false);
  standing.set(db, 'claude-web', false);
  const codexAccount = addAccount(db, 'codex', 'Mine codex');
  db.prepare('INSERT INTO conversations VALUES (?, NULL, ?, ?, ?)').run('conv-codex', 'Codex', date, date);
  db.prepare('INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, created_at, imported_from) VALUES (?, ?, ?, ?, ?, ?)').run('seg-codex', 'conv-codex', codexAccount, 'native-codex', date, 'provider-export');
  const beforeCodex = watermark();
  writeNoSettle('m-codex-export', 'seg-codex');
  db.prepare('INSERT INTO import_keys VALUES (?, ?, ?)').run('message', 'codex-export-message', 'm-codex-export');
  db.prepare('INSERT INTO import_keys VALUES (?, ?, ?)').run('segment', 'codex-export-segment', 'seg-codex');
  standing.settle(db, { websyncAfter: beforeCodex });
  assert.equal(released('m-codex-export'), false);

  // A deletion under the old trigger could record a matching source without a rename.
  write('m-old-withdrawal', claudeSeg);
  db.exec(`DROP TRIGGER history_arrival_lost;
    CREATE TRIGGER history_arrival_lost AFTER DELETE ON history_trust
    BEGIN INSERT INTO history_arrival (message_id, kept, kept_source) VALUES (old.message_id, 1, old.source); END;
    DELETE FROM history_trust WHERE message_id = 'm-old-withdrawal'`);
  assert.equal(queued('m-old-withdrawal'), true);
  standing.install(db);
  assert.equal(released('m-old-withdrawal'), false);

  // Upgrade a previous installation with a pending capture and a rename without a recorded source.
  standing.set(db, 'chatgpt-web', true);
  write('m-legacy', claudeSeg);
  writeNoSettle('m-pending', claudeSeg, 'unfinished-x');
  const seq = watermark();
  db.exec(`DROP TRIGGER history_arrival_lost;
    ALTER TABLE history_arrival DROP COLUMN kept_source;
    CREATE TRIGGER history_arrival_lost AFTER DELETE ON history_trust
    WHEN old.trust = 'released' AND EXISTS (SELECT 1 FROM history_standing WHERE source = old.source)
    AND EXISTS (SELECT 1 FROM messages WHERE id = old.message_id)
    BEGIN INSERT INTO history_arrival (message_id, kept) VALUES (old.message_id, 1)
    ON CONFLICT(message_id) DO NOTHING; END`);
  db.exec("UPDATE conversations SET title = 'Glass' WHERE id = 'conv-claude'");
  assert.equal(db.prepare("SELECT kept FROM history_arrival WHERE message_id = 'm-legacy'").get().kept, 1);
  db.exec('PRAGMA query_only = ON');
  standing.install(db, undefined, { readOnly: true });
  assert.throws(() => standing.install(db), { errcode: 8 }, 'writer must report a read-only failure');
  db.exec('PRAGMA query_only = OFF');
  // An incomplete installation must roll back the column change and the trigger drop.
  const exec = db.exec;
  let omitted = 0;
  try {
    db.exec = function(sql) {
      if (sql.startsWith('CREATE TRIGGER history_arrival_lost')) {
        omitted++;
        return;
      }
      return exec.call(this, sql);
    };
    assert.throws(() => standing.install(db), /upgrade failed/);
    assert.equal(omitted, 1);
  } finally {
    db.exec = exec;
  }
  assert.equal(db.prepare("SELECT tbl_name FROM sqlite_schema WHERE name = 'history_arrival_lost'").get().tbl_name, 'history_trust');
  assert.equal(queued('m-pending'), true);
  assert.equal(queued('m-legacy'), true);
  assert.equal(db.prepare('PRAGMA table_info(history_arrival)').all().some(c => c.name === 'kept_source'), false);
  const database = db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get().file;
  db.close();
  db = null;
  const reader = new sqlite.DatabaseSync(database, { readOnly: true });
  try {
    standing.install(reader, () => assert.fail('reader upgrade'), { readOnly: true });
    assert.throws(() => standing.install(reader), { errcode: 8 });
  } finally {
    reader.close();
  }
  db = openHub(path.join(home, 'hub'));
  assert.equal(released('m-legacy'), false, 'legacy kept row has no source');
  standing.install(db, () => assert.fail('repeated upgrade'));
  assert.equal(db.prepare("SELECT seq FROM history_arrival WHERE message_id = 'm-pending' AND kept_source IS NULL").get().seq, seq);
  db.exec("INSERT OR REPLACE INTO history_trust VALUES ('m-web-export', 'chatgpt-web', 'released')");
  transaction(db, () => db.exec("UPDATE conversations SET title = 'Sand' WHERE id = 'chat-x'"));
  checkWebRelease();
  // A file system without file numbers proves nothing, even when size and time are equal.
  {
    const run = path.join(home, '.spar', 'websync', '.run-numbers');
    fs.mkdirSync(run, { recursive: true, mode: 0o700 });
    const file = path.join(run, 'websync.jsonl');
    fs.writeFileSync(file, '{}\n', { mode: 0o600 });
    const fd = fs.openSync(file, 'r');
    const { fstatSync, lstatSync } = fs;
    try {
      assert.equal(standing.fromWebsync(file, fd), true);
      fs.fstatSync = (...args) => Object.assign(fstatSync(...args), { ino: 0n });
      assert.equal(standing.fromWebsync(file, fd), false);
      fs.lstatSync = (...args) => { const stat = lstatSync(...args); if (stat && args[1]?.bigint) stat.ino = 0n; return stat; };
      assert.equal(standing.fromWebsync(file, fd), false);
    } finally {
      fs.fstatSync = fstatSync;
      fs.lstatSync = lstatSync;
      fs.closeSync(fd);
    }
  }
} finally {
  if (db) db.close();
  fs.rmSync(home, { recursive: true, force: true });
}

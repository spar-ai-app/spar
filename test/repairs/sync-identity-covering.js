'use strict';
let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let home;
let db;
try {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-identity-covering-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;

  const { openHub, addAccount } = require('../../lib/hub/store');
  const data = require('../../lib/hub/sync-data');
  db = openHub(path.join(home, 'hub'));

  const codexId = addAccount(db, 'codex', 'Work');
  const claudeId = addAccount(db, 'claude', 'Home');

  const insertConversation = (id, title) => db.prepare('INSERT INTO conversations VALUES (?, NULL, ?, ?, ?)').run(id, title, '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z');
  const insertSegment = (id, conversationId, accountId, nativeId) => db.prepare('INSERT INTO conversation_segments VALUES (?, ?, ?, ?, NULL, NULL, ?, NULL)').run(id, conversationId, accountId, nativeId, '2024-01-01T00:00:00.000Z');

  insertConversation('conv-diff', 'Different accounts');
  insertConversation('conv-same', 'Same account');
  insertConversation('conv-one', 'One segment');
  insertConversation('conv-none', 'No segments');
  insertConversation('conv-imported', 'Imported');

  insertSegment('seg-diff-codex', 'conv-diff', codexId, 'diff-codex');
  insertSegment('seg-diff-claude', 'conv-diff', claudeId, 'diff-claude');
  insertSegment('seg-same-b', 'conv-same', codexId, 'same-b');
  insertSegment('seg-same-a', 'conv-same', codexId, 'same-a');
  insertSegment('seg-one', 'conv-one', claudeId, 'one-claude');
  insertSegment('seg-imported', 'conv-imported', codexId, 'imported-segment');

  db.prepare("INSERT INTO import_keys VALUES ('conversation', 'source-b', ?)").run('conv-imported');
  db.prepare("INSERT INTO import_keys VALUES ('conversation', 'source-a', ?)").run('conv-imported');
  db.prepare("INSERT INTO import_keys VALUES ('memory', 'memory-source', ?)").run('conv-none');

  const recordedByTable = new Map();
  const originalPrepare = db.prepare;
  db.prepare = function (sql, ...args) {
    recordedByTable.get(this._recordingTable).push(sql);
    return originalPrepare.call(db, sql, ...args);
  };

  const actualByTable = new Map();
  for (const table of ['conversation_segments', 'conversations']) {
    db._recordingTable = table;
    recordedByTable.set(table, []);
    const actual = new Map();
    const seen = new Set();
    for (const row of data.readIdentities(db, table)) {
      assert.ok(!seen.has(row.id), `duplicate id ${row.id} for ${table}`);
      seen.add(row.id);
      actual.set(row.id, row.identity);
    }
    actualByTable.set(table, actual);
  }
  db.prepare = originalPrepare;
  delete db._recordingTable;
  for (const table of ['conversation_segments', 'conversations']) {
    assert.ok(recordedByTable.get(table).length > 0, `expected recorded SQL for ${table}`);
  }

  for (const table of ['conversation_segments', 'conversations']) {
    const expected = new Map();
    const expectedSeen = new Set();
    for (const row of db.prepare(`SELECT id, identity FROM sync_identity_${table}`).all()) {
      assert.ok(!expectedSeen.has(row.id), `duplicate expected id ${row.id} for ${table}`);
      expectedSeen.add(row.id);
      expected.set(row.id, row.identity);
    }
    const actual = actualByTable.get(table);
    assert.strictEqual(actual.size, expected.size, `size mismatch for ${table}`);
    for (const [id, identity] of expected) {
      assert.ok(actual.has(id), `missing id ${id} for ${table}`);
      assert.strictEqual(actual.get(id), identity, `identity mismatch for ${table} id ${id}`);
    }
  }

  for (const table of ['conversation_segments', 'conversations']) {
    const sqls = recordedByTable.get(table).filter((sql) => sql.includes(' FROM ') && sql.includes('conversation_segments'));
    assert.ok(sqls.length > 0, `expected a conversation_segments SQL for ${table}`);
    for (const sql of sqls) {
      const params = Array((sql.match(/\?/g) || []).length).fill('conversation');
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
      const details = plan.map((row) => row.detail);
      assert.ok(details.some((detail) => detail.includes('SCAN conversation_segments USING COVERING INDEX sqlite_autoindex_conversation_segments_2')), `missing covering scan on sqlite_autoindex_conversation_segments_2 for ${table}: ${details.join('\n')}`);
      assert.ok(details.some((detail) => detail.includes('SCAN conversation_segments USING COVERING INDEX segments_by_conversation')), `missing covering scan on segments_by_conversation for ${table}: ${details.join('\n')}`);
      if (table === 'conversations') {
        assert.ok(details.some((detail) => detail.includes('import_keys USING COVERING INDEX sqlite_autoindex_import_keys_1')), `missing covering scan on sqlite_autoindex_import_keys_1 for ${table}: ${details.join('\n')}`);
        assert.ok(details.some((detail) => detail.includes('import_keys USING COVERING INDEX import_local')), `missing covering scan on import_local for ${table}: ${details.join('\n')}`);
      }
      assert.ok(!details.some((detail) => detail.includes('LEFT-JOIN') && !detail.includes('provider_accounts_1')) && !details.some((detail) => /^(SCAN|SEARCH) (imported|sessions|named|placed|keyed|owned)\b.*(LEFT-JOIN|AUTOMATIC)/.test(detail)), `unexpected LEFT-JOIN or automatic index on grouped list for ${table}: ${details.join('\n')}`);
      for (const detail of details) {
        if ((detail.includes('conversation_segments') || detail.includes('import_keys')) && !detail.includes('COVERING')) {
          assert.fail(`non-covering scan for ${table}: ${detail}`);
        }
      }
    }
  }

  db.prepare(`INSERT INTO import_keys (type, source_id, local_id) VALUES (?, ?, ?)`).run('conversation', 'gone-source', 'gone');
  {
    const actual = [...data.readIdentities(db, 'conversations')];
    assert.ok(!actual.some((row) => row.id === 'gone'), 'readIdentities returned imported id gone with no conversation');
    const expected = new Map();
    for (const row of db.prepare(`SELECT id, identity FROM sync_identity_conversations`).all()) {
      expected.set(row.id, row.identity);
    }
    assert.strictEqual(actual.length, expected.size, 'size mismatch with dangling import key');
    for (const row of actual) {
      assert.ok(expected.has(row.id), `unexpected id ${row.id} with dangling import key`);
      assert.strictEqual(row.identity, expected.get(row.id), `identity mismatch with dangling import key for ${row.id}`);
    }
  }
  db.exec('DROP INDEX import_local');
  db.exec('DROP INDEX segments_by_conversation');
  for (const table of ['conversation_segments', 'conversations']) {
    const expected = new Map();
    for (const row of db.prepare(`SELECT id, identity FROM sync_identity_${table}`).all()) {
      expected.set(row.id, row.identity);
    }
    const actual = new Map();
    for (const row of data.readIdentities(db, table)) {
      actual.set(row.id, row.identity);
    }
    assert.strictEqual(actual.size, expected.size, `size mismatch without optional indexes for ${table}`);
    for (const [id, identity] of expected) {
      assert.ok(actual.has(id), `missing id ${id} without optional indexes for ${table}`);
      assert.strictEqual(actual.get(id), identity, `identity mismatch without optional indexes for ${table} id ${id}`);
    }
  }
} finally {
  if (db && typeof db.close === 'function') {
    try { db.close(); } catch {}
  }
  if (home) fs.rmSync(home, { recursive: true, force: true });
}

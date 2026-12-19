'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { openHub, sqlite } = require('../lib/hub/store');

function snapshot(db, columns) {
  return Object.fromEntries(Object.entries(columns).map(([table, names]) => [
    table, db.prepare(`SELECT ${names.join(', ')} FROM ${table} ORDER BY rowid`).all()
  ]));
}

module.exports = function testMigrations(dir, ok) {
  const DatabaseSync = sqlite();
  const schema = version => fs.readFileSync(path.join(__dirname, 'fixtures', `hub-v${version}.sql`), 'utf8');
  const baseTables = ['provider_accounts', 'projects', 'conversations', 'conversation_segments', 'messages',
    'attachments', 'memory_entries', 'checkpoints', 'access_grants', 'import_keys', 'import_runs'];
  for (const [version, fail] of [[1, false], [2, false], [2, true], [3, false]]) {
    const folder = fs.mkdtempSync(path.join(dir, 'upgrade-'));
    const file = path.join(folder, 'spar.db');
    fs.closeSync(fs.openSync(file, 'wx', 0o600));
    const old = new DatabaseSync(file);
    try {
      old.exec(schema(1));
      old.exec(`
        PRAGMA foreign_keys = ON;
        PRAGMA journal_mode = WAL;
        INSERT INTO migrations VALUES (1, '2026-12-01');
        INSERT INTO provider_accounts VALUES ('a', 'claude-code', 'Author', '2026-12-01'), ('b', 'codex', 'Reader', '2026-12-02');
        INSERT INTO projects VALUES ('p', 'Private', 'Notes', '2026-12-01', '2026-12-02'), ('q', 'Scratch', '', '2026-12-02', '2026-12-02');
        INSERT INTO conversations VALUES ('c', 'p', 'First', '2026-12-01', '2026-12-02'), ('d', 'q', 'Second', '2026-12-02', '2026-12-02');
        INSERT INTO conversation_segments VALUES ('s', 'c', 'a', 'native', 'Native title', 'source', '2026-12-01'),
          ('t', 'd', 'b', 'native', NULL, NULL, '2026-12-02');
        INSERT INTO messages VALUES
          ('m1', 's', 'one', 0, 'user', 'Question', NULL, '2026-12-01', '{"sessionId":"native","uuid":"one","parentUuid":null}'),
          ('m2', 's', 'two', 1, 'assistant', 'Answer', 'model', '2026-12-02', '{"sessionId":"native","uuid":"two","parentUuid":"one"}'),
          ('m3', 't', 'two', 0, 'assistant', 'Other', 'model', '2026-12-02', '{"sessionId":"native","uuid":"two","parentUuid":"one"}'),
          ('m4', 's', NULL, 2, 'user', 'Another question', NULL, '2026-12-02', 'invalid JSON');
        INSERT INTO attachments VALUES ('att', 'm2', 'note.txt', 'file', 'present', NULL, X'616263');
        INSERT INTO memory_entries VALUES
          ('mem', 'project', 'p', NULL, 'decision', 'verified', 'Keep the note', 'archive', 'm2', NULL, '2026-12-01', '2026-12-02', NULL),
          ('mem2', 'agent', NULL, NULL, 'fact', 'pending', 'Read the note', NULL, NULL, NULL, '2026-12-01', '2026-12-02', 'b');
        INSERT INTO checkpoints VALUES ('cp', 'c', 'p', 'Objective', '["done"]', '[]', '[]', '[]', '["continue"]', '[]', '["m2"]', 'a', '2026-12-02');
        INSERT INTO access_grants VALUES ('a', 'p', '2026-12-01'), ('b', NULL, '2026-12-02');
        INSERT INTO import_keys VALUES ('message', 'provider-key', 'm2');
        INSERT INTO import_runs VALUES ('run', 'canonical', 'source', 'checksum', '2026-12-01', '2026-12-02', 'completed', '{}', '[]');
      `);
      const tables = [...baseTables];
      if (version >= 2) {
        old.exec(schema(2));
        old.exec(`
          INSERT INTO migrations VALUES (2, '2026-12-02');
          INSERT INTO capture_state VALUES ('a', '/sample/session.jsonl', 120, '2026-12-02', 'inode', 110, X'E298', 3);
          INSERT INTO capture_mappings VALUES ('a', '/sample', 'p');
        `);
        tables.push('capture_state', 'capture_mappings');
      }
      if (version >= 3) {
        old.exec(schema(3));
        old.exec("INSERT INTO migrations VALUES (3, '2026-12-03')");
      }
      // The first v3 ALTER succeeds before the duplicate column forces a rollback.
      if (fail) old.exec("ALTER TABLE conversation_segments ADD COLUMN current_leaf_native_id TEXT; UPDATE conversation_segments SET current_leaf_native_id = 'one' WHERE id = 's'");
      const columns = Object.fromEntries(tables.map(table => [
        table, old.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name)
      ]));
      const expected = snapshot(old, columns);
      let error;
      if (fail) {
        assert.throws(() => openHub(folder), err => {
          error = err;
          assert.match(err.message, /database was left at version 2/);
          assert.match(err.cause.message, /duplicate column name: current_leaf_native_id/);
          return true;
        });
        const reopened = new DatabaseSync(file, { readOnly: true });
        try {
          assert.equal(reopened.prepare('SELECT max(version) AS version FROM migrations').get().version, 2);
          assert.deepEqual(snapshot(reopened, columns), expected);
          assert.deepEqual(reopened.prepare('PRAGMA table_info(messages)').all().map(column => column.name), columns.messages);
        } finally {
          reopened.close();
        }
      } else {
        const upgraded = openHub(folder);
        try {
          assert.deepEqual(upgraded.prepare('SELECT version FROM migrations ORDER BY version').all().map(row => row.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
          assert.deepEqual(snapshot(upgraded, columns), expected);
          for (const table of ['project_folders', 'project_files', 'project_files_fts']) {
            assert.equal(upgraded.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
          }
          assert.deepEqual(upgraded.prepare('SELECT parent_native_id FROM messages ORDER BY id').all().map(row => row.parent_native_id),
            [null, 'one', null, null]);
          assert.deepEqual(upgraded.prepare('SELECT DISTINCT current_leaf_native_id FROM conversation_segments').all().map(row => row.current_leaf_native_id), [null]);
          assert.equal(upgraded.prepare("SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH 'Answer'").get().n, 1);
        } finally {
          upgraded.close();
        }
      }
      const backups = fs.readdirSync(folder).filter(name => name.endsWith('.bak'));
      assert.equal(backups.length, 1);
      assert.match(backups[0], new RegExp(`^spar\\.db\\.pre-v${version}-\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d\\.\\d{3}Z\\.bak$`));
      const backup = path.join(folder, backups[0]);
      if (error) assert.ok(error.message.includes(backup));
      if (['darwin', 'linux'].includes(process.platform)) assert.equal(fs.statSync(backup).mode & 0o777, 0o600);
      const saved = new DatabaseSync(backup, { readOnly: true });
      try {
        assert.equal(saved.prepare('SELECT max(version) AS version FROM migrations').get().version, version);
        assert.deepEqual(snapshot(saved, columns), expected);
      } finally {
        saved.close();
      }
    } finally {
      old.close();
    }
  }
  ok('historical v1, v2 and v3 hub fixtures preserve all rows and back up before migration, including on rollback');

  // Two processes opening the same legacy hub at once: one migrates and backs up, the other waits and sees version 4.
  if (process.platform !== 'win32') {
    const folder = fs.mkdtempSync(path.join(dir, 'concurrent-upgrade-'));
    const file = path.join(folder, 'spar.db');
    fs.closeSync(fs.openSync(file, 'wx', 0o600));
    const old = new DatabaseSync(file);
    try {
      old.exec(schema(1));
      old.exec(schema(2));
      old.exec(`
        PRAGMA journal_mode = WAL;
        INSERT INTO migrations VALUES (1, '2026-12-01'), (2, '2026-12-02');
        INSERT INTO provider_accounts VALUES ('a', 'claude', 'Author', '2026-12-01');
      `);
    } finally {
      old.close();
    }
    const store = path.join(__dirname, '../lib/hub/store.js');
    // Both processes wait for the same start file, so their opens really overlap.
    const go = path.join(folder, 'go');
    const opener = `const fs=require("fs");const w=new Int32Array(new SharedArrayBuffer(4));` +
      `const end=Date.now()+10000;while(!fs.existsSync(${JSON.stringify(go)})&&Date.now()<end)Atomics.wait(w,0,0,2);` +
      `require(${JSON.stringify(store)}).openHub(${JSON.stringify(folder)}).close()`;
    const node = [process.execPath, ...process.execArgv.filter(arg => arg === '--experimental-sqlite')].map(arg => JSON.stringify(arg)).join(' ');
    const script = `${node} -e '${opener}' & first=$!; ${node} -e '${opener}' & second=$!; ` +
      `sleep 0.5; : > ${JSON.stringify(go)}; wait $first && wait $second`;
    const result = require('node:child_process').spawnSync('/bin/sh', ['-c', script], { encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    const names = fs.readdirSync(folder);
    assert.equal(names.filter(name => name.endsWith('.bak')).length, 1, names.join(', '));
    assert.equal(names.filter(name => name.endsWith('.partial')).length, 0, names.join(', '));
    const saved = new DatabaseSync(path.join(folder, names.find(name => name.endsWith('.bak'))), { readOnly: true });
    try {
      assert.equal(saved.prepare('SELECT max(version) AS version FROM migrations').get().version, 2);
      assert.deepEqual(saved.prepare('SELECT id, label FROM provider_accounts').all().map(row => ({ ...row })), [{ id: 'a', label: 'Author' }]);
    } finally {
      saved.close();
    }
    const upgraded = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(upgraded.prepare('SELECT max(version) AS version FROM migrations').get().version, 12);
      assert.equal(upgraded.prepare('SELECT count(*) AS n FROM provider_accounts').get().n, 1);
    } finally {
      upgraded.close();
    }
    ok('two processes opening one legacy hub migrate once and leave exactly one complete backup');
  }
};

// Used by migration tests that rebuild an older schema from a populated hub.
function dropFiles(db) {
  db.exec(`DROP TRIGGER IF EXISTS file_INSERT; DROP TRIGGER IF EXISTS file_UPDATE; DROP TRIGGER IF EXISTS file_DELETE;
      DROP TRIGGER IF EXISTS file_private; DROP TRIGGER IF EXISTS file_applied;
      DROP TRIGGER IF EXISTS file_key_INSERT; DROP TRIGGER IF EXISTS file_key_DELETE;
      DROP TRIGGER IF EXISTS file_stage_gone; DROP TRIGGER IF EXISTS file_stage_private;
      DROP TABLE IF EXISTS file_stage_parts; DROP TABLE IF EXISTS file_stage_jobs;
      DROP TABLE IF EXISTS file_slots; DROP TABLE IF EXISTS file_changes; DROP INDEX IF EXISTS attachment_keys;`);
}

module.exports.dropFiles = dropFiles;

function dropSync(db) {
  dropFiles(db);
  for (const table of Object.keys(require('../lib/hub/sync-data').tables)) {
    for (const event of ['INSERT', 'UPDATE', 'DELETE']) db.exec(`DROP TRIGGER IF EXISTS sync_${table}_${event}`);
    db.exec(`DROP VIEW sync_identity_${table}`);
  }
  db.exec('DROP TABLE sync_config; DROP TABLE sync_outbox; DROP TABLE sync_versions; DROP TABLE sync_peers; DROP TABLE sync_snapshot;');
}

module.exports.dropSync = dropSync;

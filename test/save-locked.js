'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { restarting, openHub, addAccount, transaction } = require('../lib/hub/store');
const { markRun, migrate } = require('../lib/hub/quarantine');
const planDetail = require('./plan-detail');

function checkPlan(db) {
  let plan;
  markRun({
    prepare(sql) {
      return { run(id) { plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(id).map(planDetail); } };
    }
  }, 'm');
  const details = plan.join('\n');
  assert.doesNotMatch(details, /LIST SUBQUERY|BLOOM FILTER|SCAN\s+(?:TABLE\s+)?(?:main\.)?import_keys\b/i);
  assert.equal(plan.filter(line => /SEARCH\s+(?:TABLE\s+)?(?:main\.)?import_keys\b.*\(type\s*=\s*\?\s+AND\s+local_id\s*=\s*\?\)/i.test(line)).length, 2, details);
}

const oldReleased = `SELECT m.id FROM conversation_segments s JOIN matches r ON r.id = s.conversation_id
    JOIN messages m ON m.segment_id = s.id
    WHERE s.imported_from = 'spar-match' AND instr(s.native_id, 'spar-match:' || r.id || ':') = 1
      AND (m.native_id IS NULL OR m.native_id LIKE 'artifact:%')
      AND CASE WHEN json_valid(r.raw_json) THEN json_extract(r.raw_json, '$.sync_origin') IS NULL ELSE 0 END
      AND r.id NOT IN (SELECT local_id FROM import_keys WHERE type = 'conversation')
      AND m.id NOT IN (SELECT local_id FROM import_keys WHERE type = 'message')`;

function checkUpgrade(dir, db) {
  db.exec(`
    DROP TRIGGER history_insert; DROP TRIGGER history_edit;
    DROP TRIGGER history_title; DROP TRIGGER history_segment;
    DROP TABLE history_trust; DROP TABLE history_release_log;
    DROP INDEX import_local;
    DELETE FROM migrations WHERE version = 12;
    INSERT INTO messages(id, segment_id, position, role, content, created_at) VALUES ('other','s',2,'user','text','d');
    INSERT INTO import_keys VALUES ('message','other-key','other'), ('segment','seg','c'), ('attachment','att','m');
  `);
  const expected = db.prepare(`SELECT id, CASE WHEN id IN (${oldReleased}) THEN 'released' ELSE 'quarantined' END AS trust
    FROM messages ORDER BY id`).all();
  assert.deepEqual(expected.map(row => row.trust), ['released', 'quarantined']);
  const upgraded = openHub(dir);
  try {
    checkPlan(upgraded);
    const rows = upgraded.prepare(`SELECT m.id, coalesce(h.trust, 'quarantined') AS trust
      FROM messages m LEFT JOIN history_trust h ON h.message_id = m.id ORDER BY m.id`);
    assert.deepEqual(rows.all(), expected);
    upgraded.exec('DELETE FROM history_trust');
    for (const { id } of expected) markRun(upgraded, id);
    assert.deepEqual(rows.all(), expected);
  } finally { upgraded.close(); }
}

function checkExisting(dir, db) {
  const prototype = Object.getPrototypeOf(db);
  const exec = prototype.exec;
  prototype.exec = function (sql) {
    assert.doesNotMatch(sql, /BEGIN IMMEDIATE/i);
    return exec.call(this, sql);
  };
  try {
    openHub(dir, { recover: false }).close();
  } finally { prototype.exec = exec; }
}

function checkBusy(dir, db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = spawnSync(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), '-e',
      "require(process.argv[1]).openHub(process.argv[2], { busyTimeout: 0, recover: false }).close()",
      require.resolve('../lib/hub/store'), dir], { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'import_local'").get(), undefined);
  } finally { db.exec('ROLLBACK'); }
}

function checkActivityIndex(dir, db) {
  db.exec('DROP INDEX history_activity');
  const quarantine = require('../lib/hub/quarantine');
  const install = quarantine.installIndex;
  let opened = false;
  quarantine.installIndex = writer => {
    install(writer);
    // The build holds the write lock and the index is still invisible to other connections.
    const result = spawnSync(process.execPath, [...process.execArgv.filter(arg => arg === '--experimental-sqlite'), '-e',
      `const hub = require(process.argv[1]).openHub(process.argv[2], { busyTimeout: 0 });
       require('node:assert').equal(hub.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='history_activity'").get().n, 0);
       hub.close();`, require.resolve('../lib/hub/store'), dir], { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    opened = true;
  };
  try {
    openHub(dir).close();
    assert.ok(opened);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='history_activity'").get());
    assert.deepEqual(db.prepare('PRAGMA index_info(history_activity)').all().map(row => row.name), ['segment_id', 'created_at', 'id']);
  } finally { quarantine.installIndex = install; }
}

function checkNewer(dir, db) {
  const sync = require('../lib/hub/sync-data');
  const refresh = sync.refreshMatchCapture;
  sync.refreshMatchCapture = connection => {
    refresh(connection);
    db.exec("INSERT INTO migrations VALUES (13, 'd')");
  };
  try {
    assert.throws(() => openHub(dir), { code: 'SPAR_HUB_NEWER', message: restarting });
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'import_local'").get(), undefined);
  } finally {
    sync.refreshMatchCapture = refresh;
  }
}

function malformedMatch(db) {
  // Only the fixture can bypass capture. The surrounding transaction owns the DDL.
  const triggers = db.prepare(`SELECT name, sql FROM sqlite_schema
    WHERE type = 'trigger' AND tbl_name = 'matches' ORDER BY rowid`);
  const saved = triggers.all();
  assert.ok(saved.length);
  for (const { name } of saved) db.exec(`DROP TRIGGER "${name.replaceAll('"', '""')}"`);
  db.exec("UPDATE matches SET raw_json = '{'");
  for (const { sql } of saved) db.exec(sql);
  assert.deepEqual(triggers.all(), saved);
}

function compare(db) {
  const account = addAccount(db, 'claude', 'Test');
  db.exec(`
    CREATE TRIGGER validate_fixture BEFORE UPDATE OF raw_json ON matches
      BEGIN SELECT json_extract(NEW.raw_json, '$.sync_origin'); END;
    INSERT INTO conversations VALUES ('c', NULL, 'Test', 'd', 'd');
    INSERT INTO matches VALUES ('c', 'chat', '{}');
    INSERT INTO conversation_segments VALUES ('s', 'c', '${account}', 'spar-match:c:left', NULL, 'spar-match', 'd', NULL);
    INSERT INTO messages(id, segment_id, position, role, content, created_at) VALUES ('m','s',1,'user','text','d');
  `);
  const old = db.prepare(`SELECT count(*) AS n FROM (${oldReleased})`);
  const count = db.prepare("SELECT count(*) AS n FROM history_trust WHERE source = 'spar-run' AND trust = 'released'");
  const key = db.prepare("INSERT INTO import_keys VALUES (?, 'src', ?)");
  assert.throws(() => key.run('message', null), /NOT NULL/);
  for (const id of ['m', null]) {
    db.prepare('UPDATE messages SET id = ?').run(id);
    for (const message of [false, true]) for (const conversation of [false, true]) {
      db.exec('DELETE FROM import_keys');
      if (message) key.run('message', 'm');
      if (conversation) key.run('conversation', 'c');
      for (const local of [false, true]) {
        if (local) db.prepare('INSERT INTO local_only_messages VALUES (?)').run(id);
        for (const origin of [undefined, null, 'peer', false, 'invalid']) {
          const json = origin === 'invalid' ? '{' : JSON.stringify({ sync_origin: origin, local_only: local });
          if (origin === 'invalid') malformedMatch(db);
          else db.prepare('UPDATE matches SET raw_json = ?').run(json);
          for (const native of [null, 'artifact:file', 'other']) {
            db.prepare('UPDATE messages SET native_id = ?').run(native);
            const expected = old.get().n;
            const label = JSON.stringify({ id, message, conversation, local, json, native });
            markRun(db, id);
            assert.equal(count.get().n, id === null ? 0 : expected, label);
            db.exec('DELETE FROM history_trust');
            migrate(db);
            assert.equal(count.get().n, expected, label);
            db.exec('DELETE FROM history_trust');
          }
        }
        db.exec('DELETE FROM local_only_messages');
      }
    }
  }
}

module.exports = function saveLocked(ok) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-save-'));
  let db = openHub(dir);
  try {
    checkPlan(db);
    checkExisting(dir, db);
    checkActivityIndex(dir, db);
    ok('A second writable hub opens while the first builds history_activity');
    db.exec('DROP INDEX import_local');
    checkBusy(dir, db);
    db.close();
    db = openHub(dir);
    checkPlan(db);
    transaction(db, () => compare(db));
    db.exec(`DELETE FROM import_keys;
      UPDATE messages SET id = 'm', native_id = NULL;
      UPDATE matches SET raw_json = '{}';`);
    db.close();
    db = openHub(dir);
    assert.equal(db.prepare('SELECT count(*) AS n FROM history_trust').get().n, 0, 'normal open must not backfill');
    checkUpgrade(dir, db);
    db.exec('DROP INDEX import_local');
    db.exec('CREATE TABLE import_local(id TEXT)');
    assert.throws(() => openHub(dir), /already a table named import_local/i);
    db.exec('DROP TABLE import_local');
    checkNewer(dir, db);
    ok('indexed quarantine checks on fresh and existing hubs agree with NOT IN');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

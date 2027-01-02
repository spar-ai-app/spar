'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

require('./remote-reads.cjs')(async ({ db, call, slowDelivery, text, success, race, grant, project, conversation, clients, activation, quarantine, store, held, setupFiles, gated, root }) => {
  const failures = [];
  const newest = '2099-01-01T00:00:00Z';
  db.prepare(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
    VALUES ('lake-new', ?, 99999, 'user', 'Reed', ?)`).run(project + '-segment', newest);
  for (const name of ['list_conversations', 'get_conversation']) {
    db.exec("DELETE FROM local_only_messages WHERE message_id = 'lake-new'");
    quarantine.release(db, conversation);
    const answer = success(await race(name, name === 'get_conversation' ? { conversation } : {}, () => {
      if (name === 'get_conversation') db.exec("INSERT INTO local_only_messages VALUES ('lake-new')");
      else db.exec("DELETE FROM history_trust WHERE message_id = 'lake-new'");
    }));
    const row = answer.items?.[0] ?? answer;
    assert.ok(row.updated_at);
    assert.doesNotMatch(JSON.stringify(answer), /2099-01-01/, name);
  }
  db.exec("DELETE FROM local_only_messages WHERE message_id = 'lake-new'; DELETE FROM history_trust WHERE message_id = 'lake-new'; DELETE FROM messages WHERE id = 'lake-new'");
  grant(db, clients[0].id, 'fake-harbor');
  db.exec(`CREATE TEMP TABLE remote_selection (project TEXT, checkpoint_write INTEGER, all_projects INTEGER);
    INSERT INTO remote_selection VALUES ('fake-orchard', 0, 1);
    CREATE TEMP VIEW access_grants AS SELECT g.* FROM main.access_grants g
      JOIN remote_selection s ON s.all_projects = 1 OR s.project = g.project_id`);
  activation.mode = 'PRIVATE';
  const narrowed = await race('list_projects', {}, () => db.exec('UPDATE remote_selection SET all_projects = 0'));
  activation.mode = 'SYNTHETIC';
  if (!narrowed.isError || !/denied/i.test(text(narrowed))) failures.push('selection');
  db.exec('DROP VIEW temp.access_grants; DROP TABLE temp.remote_selection');
  db.prepare("DELETE FROM access_grants WHERE project_id = 'fake-harbor' AND provider_account_id = ?").run(clients[0].id);
  const checks = require('../../lib/remote/read-check');
  const match = { id: conversation, match: {} };
  const note = db.prepare('SELECT content FROM memory_entries WHERE id = ?').get(project + '-memory');
  db.exec(`BEGIN;
    INSERT INTO matches VALUES ('fake-orchard-chat', 'chat', '{"id":"fake-orchard-chat","players":[]}');
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 5500)
    INSERT INTO messages (id, segment_id, position, role, content, created_at)
      SELECT 'reed-' || i, 'fake-orchard-segment', i, 'user', 'Reed', '2025-01-01' FROM n;
    INSERT INTO history_trust SELECT id, 'synthetic', 'released' FROM messages WHERE id LIKE 'reed-%';
    UPDATE memory_entries SET content = 'Orchard' || printf('%8000000s', '') WHERE id = 'fake-orchard-memory';
    COMMIT`);
  const deliveries = [];
  const originalDigest = checks.digestSteps;
  checks.digestSteps = (...args) => {
    deliveries.push(held());
    return originalDigest(...args);
  };
  try {
    const page = success(await call('list_conversations', { limit: 1 }));
    assert.equal(page.items[0].match.id, conversation);
    const notes = success(await call('search_memory', { query: 'orchard', limit: 1 }));
    assert.ok(notes.items[0].excerpt.length < 40000);
    assert.deepEqual(deliveries, [false, true, false, true]);
    assert.equal(text(await slowDelivery('list_projects')), require('../../lib/hub/search-process').readTimedOut);
  } finally { checks.digestSteps = originalDigest; }
  const evidence = checks.capture(db, clients[0].id, 'list_conversations', { items: [match] },
    { memories: [project + '-memory'] });
  if (evidence.ids.messages.length > 5000 || Buffer.byteLength(JSON.stringify(evidence)) > 256 * 1024) failures.push('size');
  const overflow = checks.capture(db, clients[0].id, 'get_messages', { items: [] },
    { messages: Array.from({ length: 5500 }, (_, i) => 'reed-' + (i + 1)) });
  assert.deepEqual(overflow.ids.scopes, [conversation]);
  assert.equal(overflow.ids.messages.length, 0);
  const largeUse = checks.capture(db, clients[0].id, 'get_messages', { items: [] },
    { witnesses: [['reed-1', 'x'.repeat(256 * 1024)]] });
  assert.deepEqual(largeUse.ids.scopes, [conversation]);
  assert.ok(Buffer.byteLength(JSON.stringify(largeUse)) <= 256 * 1024);

  const digest = store.lock(() => checks.digest(db, clients[0].id, 'list_conversations', evidence.ids));
  assert.equal(digest, evidence.digest);
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(5501) UNION ALL SELECT i+1 FROM n WHERE i < 20000)
    INSERT INTO messages (id, segment_id, position, role, content, created_at)
      SELECT 'reed-' || i, 'fake-orchard-segment', i, 'user', 'Reed', '2025-01-01' FROM n`);
  assert.match(text(await call('list_conversations', { limit: 1 })), /smaller page/);
  db.exec("DELETE FROM messages WHERE id LIKE 'reed-%' AND position > 5500");
  db.exec('DROP INDEX history_activity');
  assert.equal(success(await call('list_conversations', { limit: 1 })).items[0].match.id, conversation);
  quarantine.installIndex(db);
  const prepare = db.prepare.bind(db);
  const limits = [];
  db.prepare = sql => {
    const stmt = prepare(sql);
    stmt.iterate = undefined;
    if (sql.includes('ORDER BY s.id LIMIT') || sql.includes('ORDER BY m.created_at, m.id LIMIT')) {
      const all = stmt.all.bind(stmt);
      stmt.all = (...args) => { limits.push(args.at(-1)); return all(...args); };
    }
    return stmt;
  };
  try {
    assert.equal(checks.digest(db, clients[0].id, 'list_conversations', evidence.ids), digest);
    assert.deepEqual(limits, [20001, 20000]);
  } finally { db.prepare = prepare; }
  try {
    checks.digestSteps = () => { throw Object.assign(new Error('locked'), { code: 'ERR_SQLITE_ERROR', errcode: 517 }); };
    assert.match(text(await call('list_projects')), /busy/i);
  } finally { checks.digestSteps = originalDigest; }
  db.exec("DELETE FROM history_trust WHERE message_id = 'reed-3000'");
  assert.notEqual(checks.digest(db, clients[0].id, 'list_conversations', evidence.ids), digest);
  assert.notEqual(checks.digest(db, clients[0].id, 'get_messages', overflow.ids), overflow.digest);
  db.exec(`BEGIN;
    DELETE FROM messages WHERE id LIKE 'reed-%';
    DELETE FROM matches WHERE id = 'fake-orchard-chat';
    COMMIT`);
  db.prepare('UPDATE memory_entries SET content = ? WHERE id = ?').run(note.content, project + '-memory');
  assert.deepEqual(failures, []);
  const { cases, tools, file } = setupFiles();
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const original = fs.readFileSync(file);
  const version = () => db.prepare('SELECT total_changes(), data_version FROM pragma_data_version').get();
  const initial = version();
  const trace = path.join(root, 'trace');
  gated();
  for (const [name, args] of Object.entries(cases)) {
    fs.writeFileSync(trace, '');
    const expected = require('../../lib/hub/mcp').callTool(tools, { name: 'spar_' + name, arguments: args });
    const actual = success(await call(name, args));
    const direct = success(expected);
    if (direct.as_of) {
      assert.ok(Number.isFinite(Date.parse(actual.as_of)));
      direct.as_of = actual.as_of;
    }
    assert.deepEqual(actual, direct, name);
    assert.equal(fs.readFileSync(trace, 'utf8'), 'x', name);
  }
  fs.unlinkSync(trace);
  assert.deepEqual(version(), initial);
  assert.ok(original.equals(fs.readFileSync(file)));
  console.log('Remote reads stay responsive, bounded, current and read-only. All 15 replies match.');
});

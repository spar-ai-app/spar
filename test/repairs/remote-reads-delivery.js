'use strict';

const assert = require('node:assert/strict');

require('./remote-reads.cjs')(async ({ db, call, held, store, slowDelivery, success, refuse, changed, race, snapshot, clients, grant, project, conversation, quarantine }) => {
  const checks = require('../../lib/remote/read-check');
  const { readTimedOut, changed: accessChanged } = require('../../lib/hub/search-process');
  const names = ['health', 'enterprise_context'];
  const prepare = db.prepare.bind(db);
  const other = new (require('node:sqlite').DatabaseSync)(prepare('PRAGMA database_list').get().file);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  try {
    assert.equal(prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    other.exec('BEGIN IMMEDIATE');
    try { success(await call('health')); } finally { other.exec('ROLLBACK'); }

    for (const mode of ['error', 'missing', 'withdraw']) {
      const answer = call('health');
      let hit = false;
      db.prepare = sql => {
        const stmt = prepare(sql);
        if (sql.includes("provider = 'remote'")) {
          const get = stmt.get.bind(stmt);
          stmt.get = (...args) => {
            if (held()) return get(...args);
            hit = true;
            if (mode === 'error') throw new Error('Cold query failed');
            if (mode === 'missing') return undefined;
            other.exec("BEGIN IMMEDIATE; DELETE FROM history_trust WHERE message_id = 'fake-orchard-message'; COMMIT");
            return get(...args);
          };
        }
        return stmt;
      };
      let reply;
      try { reply = await answer; } finally { db.prepare = prepare; }
      assert.ok(hit);
      if (mode === 'withdraw') {
        assert.deepEqual(reply, { isError: true, content: [{ type: 'text', text: accessChanged }] });
        quarantine.release(db, conversation);
      } else success(reply);
    }
    // A web-only difference during warming must not spend the single retry.
    const original = checks.digestSteps;
    const passes = [];
    checks.digestSteps = function* (...args) {
      passes.push(held());
      const digest = yield* original(...args);
      return held() ? digest : digest.split('.')[0] + '.stale';
    };
    try { success(await call('health')); } finally { checks.digestSteps = original; }
    assert.deepEqual(passes, [false, true]);

    for (const name of [...names, 'list_projects', 'get_messages']) {
      const args = name === 'get_messages' ? { conversation } : {};
      const answer = call(name, args);
      const phases = [];
      const statements = new Set();
      const exec = db.exec.bind(db);
      db.exec = sql => {
        if (sql.startsWith('BEGIN')) phases.push([sql, held()]);
        return exec(sql);
      };
      db.prepare = sql => {
        assert.ok(!held(), sql);
        assert.ok(!statements.has(sql), sql);
        Atomics.wait(pause, 0, 0, statements.size ? 5 : 300);
        statements.add(sql);
        return prepare(sql);
      };
      try { success(await answer); }
      finally { db.prepare = prepare; db.exec = exec; }
      assert.ok([...statements].some(sql => sql.includes('json_each($ids)')), name);
      assert.deepEqual(phases, [['BEGIN', true]], name);
      const digest = checks.digestSteps;
      checks.digestSteps = (...params) => {
        if (held()) Atomics.wait(pause, 0, 0, 300);
        return digest(...params);
      };
      try {
        assert.deepEqual(await call(name, args), { isError: true, content: [{ type: 'text', text: readTimedOut }] });
      } finally { checks.digestSteps = digest; }

      const pending = call(name, args);
      const lock = store.lock;
      let wrote = false, yielded = false;
      db.prepare = sql => {
        if (!wrote && sql.includes('json_each($ids)')) {
          other.exec('BEGIN IMMEDIATE');
          wrote = true;
          setImmediate(() => { yielded = true; });
        }
        return prepare(sql);
      };
      store.lock = work => {
        assert.ok(wrote && yielded);
        other.prepare('DELETE FROM access_grants WHERE provider_account_id = ?').run(clients[0].id);
        other.exec('COMMIT');
        return lock(work);
      };
      try {
        const result = await pending;
        assert.equal(result.isError, true);
        assert.equal(result.content[0].text, names.includes(name) ? accessChanged
          : 'Tool request invalid, unavailable or access denied.');
      } finally { store.lock = lock; db.prepare = prepare; }
      grant(db, clients[0].id, project);
    }
    // Access still matches. Only repeating the digest can detect this withdrawal.
    const pending = call('health');
    const lock = store.lock;
    store.lock = work => {
      other.exec("DELETE FROM history_trust WHERE message_id = 'fake-orchard-message'");
      return lock(work);
    };
    try {
      assert.deepEqual(await pending, { isError: true, content: [{ type: 'text', text: accessChanged }] });
    } finally { store.lock = lock; }
    quarantine.release(db, conversation);
  } finally { other.close(); }
  const tools = require('../../lib/hub/mcp-tools').createTools(db, clients[0], { remote: true });
  for (const name of names) {
    for (const key of ['messages', 'files', 'attachments', 'scopes']) {
      assert.throws(() => checks.capture(db, clients[0].id, name, {}, { [key]: ['unexpected'] }),
        { message: accessChanged }, key);
    }
    const tool = tools.get('spar_' + name);
    assert.match(tool.description, /Totals.*as_of/);
    // Observe the SQLite snapshot itself before the first data query, on every platform.
    let snapshotAt, started;
    db.prepare = query => {
      const stmt = prepare(query);
      if (query.includes("strftime(") && query.includes('AS at FROM sqlite_schema')) {
        const get = stmt.get.bind(stmt);
        stmt.get = (...args) => {
          const row = get(...args);
          snapshotAt = row.at;
          return row;
        };
      }
      if (!started && query.includes(name === 'health' ? 'FROM provider_accounts a' : 'FROM memory_entries e')) {
        assert.ok(snapshotAt, name);
        started = snapshotAt;
      }
      return stmt;
    };
    try {
      const report = tool.run({});
      assert.ok(started, name);
      assert.equal(report.as_of, started, name);
    } finally { db.prepare = prepare; }
  }
  // An empty local match has a visible title and date but no message witness.
  db.exec(`INSERT INTO conversations VALUES ('empty','fake-orchard','Empty','2020-01-01','2020-01-01');
    INSERT INTO matches VALUES ('empty','chat','{"id":"empty","players":[]}');
    UPDATE conversation_segments SET imported_from = 'tree' WHERE id = 'fake-orchard-segment';
    INSERT INTO capture_state SELECT id, 'tree', 1, 'old', '', 1, zeroblob(0), 1 FROM provider_accounts WHERE provider = 'synthetic';
    INSERT INTO import_runs VALUES ('run','canonical','tree','','2020-01-01','2020-01-01','completed','{}','[]')`);
  quarantine.release(db, conversation);
  for (const name of names) {
    const sql = [];
    // Admission runs synchronously. Capture every statement after the child starts.
    const answer = call(name);
    const exec = db.exec.bind(db);
    db.exec = query => { sql.push(query); return exec(query); };
    db.prepare = query => { sql.push(query); return prepare(query); };
    try {
      const report = success(await answer);
      if (name === 'enterprise_context') assert.equal(report.recent.find(row => row.conversation_id === 'empty')?.title, 'Empty');
    } finally { db.prepare = prepare; db.exec = exec; }
    assert.ok(sql.some(query => query.includes('access_grants')));
    assert.ok(sql.some(query => query.includes('messages m')));
    assert.ok(sql.some(query => query.includes('capture_state')));
    for (const query of sql) {
      if (!/\b(messages|attachments|history_trust|conversation_segments)\b/i.test(query)) continue;
      const plan = prepare('EXPLAIN QUERY PLAN ' + query).all().map(row => row.detail);
      for (const step of plan) {
        // json_each walks the bounded list of evidence keys.
        assert.doesNotMatch(step, /^SCAN (?!keys VIRTUAL TABLE|CONSTANT ROW)/, plan.join('\n'));
      }
      assert.doesNotMatch(query, /\b(count|sum|max|min)\s*\(/i);
    }
    assert.deepEqual(await slowDelivery(name), { isError: true, content: [{ type: 'text', text: readTimedOut }] });
    const client = clients[0];
    db.exec(`CREATE TEMP TABLE remote_selection (project TEXT, checkpoint_write INTEGER, all_projects INTEGER);
      INSERT INTO remote_selection VALUES ('fake-orchard', 0, 1);
      CREATE TEMP VIEW access_grants AS SELECT g.* FROM main.access_grants g
        JOIN remote_selection s ON s.all_projects = 1 OR s.project = g.project_id`);
    await refuse(name, () => db.exec('UPDATE remote_selection SET all_projects = 0'));
    db.exec('DROP VIEW temp.access_grants; DROP TABLE temp.remote_selection');
    await refuse(name, () => prepare("INSERT INTO remote_checkpoint_grants VALUES (?, 'fake-orchard')").run(client.id));
    db.exec('DELETE FROM remote_checkpoint_grants');
    await refuse(name, () => { client.revoked = true; });
    client.revoked = false;
    await refuse(name, () => prepare('DELETE FROM access_grants WHERE provider_account_id = ?').run(client.id));
    grant(db, client.id, project);
    await refuse(name, () => prepare("UPDATE provider_accounts SET label = label || 'x' WHERE id = ?").run(client.id));
    // Even when no attachment is missing and the page is empty, this source is in scope.
    await refuse(name, () => db.exec("UPDATE provider_accounts SET label = label || 'x' WHERE provider = 'synthetic'"),
      name === 'health' ? { cursor: 10 } : {});
    quarantine.release(db, conversation);
    await refuse(name, () => {
      db.exec("UPDATE messages SET created_at = datetime(created_at, '+1 day') WHERE id = 'fake-orchard-message'");
      quarantine.release(db, conversation);
    });
    await refuse(name, () => db.exec("UPDATE conversations SET project_id = 'fake-harbor' WHERE id = 'fake-orchard-chat'"));
    db.exec("UPDATE conversations SET project_id = 'fake-orchard' WHERE id = 'fake-orchard-chat'");
  }
  await refuse('enterprise_context', () => db.exec("UPDATE matches SET raw_json = json_set(raw_json, '$.local_only', 1) WHERE id = 'empty'"));
  assert.ok(!success(await call('enterprise_context')).recent.some(row => row.conversation_id === 'empty'));
  db.exec("UPDATE matches SET raw_json = json_remove(raw_json, '$.local_only') WHERE id = 'empty'");
  await refuse('enterprise_context', () => db.exec(`INSERT INTO conversation_segments
    SELECT 'private-segment', 'empty', id, 'private-segment', NULL, NULL, '2021-01-01', NULL
    FROM provider_accounts WHERE provider = 'synthetic';
    INSERT INTO messages (id, segment_id, position, role, content, created_at)
    VALUES ('private-message', 'private-segment', 0, 'user', 'Private', '2021-01-01')`));
  db.exec("DELETE FROM messages WHERE id = 'private-message'; DELETE FROM conversation_segments WHERE id = 'private-segment'");
  await refuse('enterprise_context', () => db.exec("DELETE FROM matches WHERE id = 'empty'"));
  db.exec(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
    VALUES ('lake-new', 'fake-orchard-segment', 99999, 'user', 'Reed', '2099-01-01T00:00:00Z')`);
  for (const name of names) {
    db.exec("DELETE FROM local_only_messages WHERE message_id = 'lake-new'");
    quarantine.release(db, conversation);
    const answer = await changed(name, () => db.exec(name === 'health'
      ? "INSERT INTO local_only_messages VALUES ('lake-new')" : "DELETE FROM history_trust WHERE message_id = 'lake-new'"));
    const row = answer.rows?.[0] ?? answer.recent[0];
    assert.ok(row.last_message_at || row.date);
    assert.doesNotMatch(JSON.stringify(answer), /2099-01-01/, name);
    if (name === 'enterprise_context') assert.equal(answer.projects[0].last_activity, row.date);
  }
  db.exec(`INSERT INTO attachments VALUES ('held','lake-new','file','file','missing',NULL,NULL);
    INSERT INTO attachments VALUES ('private','fake-harbor-message','file','file','missing',NULL,NULL)`);
  quarantine.release(db, 'fake-harbor-chat');
  const health = () => call('health').then(success);
  const initial = await health();
  assert.equal(initial.gaps, 0);
  assert.equal(initial.rows[0].held_back, true);
  const earlier = success(await race('health', {}, () => db.exec("INSERT INTO local_only_messages VALUES ('lake-new')")));
  assert.equal(earlier.as_of, snapshot());
  assert.equal(earlier.rows[0].held_back, true);
  assert.equal((await health()).rows[0].held_back, false);
  for (const name of names) {
    const before = success(await race(name, {}, () => db.exec(`DELETE FROM local_only_messages WHERE message_id = 'lake-new';
      INSERT INTO attachments VALUES ('added','fake-orchard-message','file','file','missing',NULL,NULL)`)));
    assert.equal(before.as_of, snapshot());
    if (name === 'health') {
      assert.equal(before.gaps, 0);
      assert.equal(before.rows[0].gaps, 0);
      assert.equal(before.rows[0].held_back, false);
      assert.equal((await health()).gaps, 1);
    } else {
      assert.doesNotMatch(before.coverage, /newer messages/);
      assert.match(success(await call(name)).coverage, /newer messages/);
    }
    db.exec("DELETE FROM attachments WHERE id = 'added'; INSERT INTO local_only_messages VALUES ('lake-new')");
  }
});

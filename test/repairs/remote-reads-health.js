'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

require('./remote-reads.cjs')(async ({ db, held, call, success, race, refuse, changed, quarantine, conversation, root, gated, snapshot, ready, release, settings, text }) => {
  const health = await changed('health', () => quarantine.hold(db, conversation));
  assert.deepEqual(health.rows, []);
  quarantine.release(db, conversation);
  // The number of witnesses must stay small even with many imported paths.
  const counts = path.join(root, 'counts');
  fs.writeFileSync(counts, '');
  gated();
  db.exec(`BEGIN;
    WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i < 11)
    INSERT INTO provider_accounts SELECT 'fern'||i, CASE WHEN i=4 THEN 'chatgpt' ELSE 'codex' END, 'Fern '||i, '2025-01-01' FROM n;
    INSERT INTO conversations SELECT id, 'fake-orchard', label, created_at, created_at
      FROM provider_accounts WHERE id LIKE 'fern%';
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 5000)
    INSERT INTO conversation_segments SELECT 'leaf'||i, 'fern'||(i%12), 'fern'||(i%12),
      'leaf'||i, NULL, 'file'||i, '2025-01-01', NULL FROM n;
    INSERT INTO messages SELECT id, id, id, 0, 'user', 'Leaf', NULL, created_at, NULL, NULL
      FROM conversation_segments WHERE id LIKE 'leaf%';
    INSERT INTO history_trust SELECT id, 'synthetic', 'released' FROM messages WHERE id LIKE 'leaf%';
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 10000)
    INSERT INTO attachments SELECT 'gap'||i, 'leaf'||(1+i%5000), 'leaf', 'file', 'missing', NULL, NULL FROM n;
    COMMIT`);
  const healthPage = await call('health');
  const summary = await call('enterprise_context');
  const sizes = fs.readFileSync(counts, 'utf8').trim().split('\n').map(Number);
  fs.unlinkSync(counts);
  settings.execArgv = [];
  assert.ok(sizes.length === 2 && sizes.every(n => n > 0 && n < 100), JSON.stringify(sizes));
  const { sources, gaps } = success(healthPage);
  assert.ok(sources >= 12);
  assert.match(success(summary).coverage, /newest check/);
  assert.equal(gaps, 10000);
  // Queue another MCP request as the first of twenty slow statements starts.
  const pending = call('health');
  const prepare = db.prepare.bind(db);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let ping, count = 0, longest = 0, turns = 0;
  db.prepare = sql => {
    const statement = prepare(sql);
    if (sql.startsWith('PRAGMA')) return statement;
    for (const method of ['get', 'all']) {
      const run = statement[method].bind(statement);
      statement[method] = (...args) => {
        if (!held() && count < 20) {
          const start = performance.now();
          if (++count === 1) ping = new Promise(resolve => setImmediate(resolve))
            .then(() => call('ping', {}, 1)).then(reply => ({ reply, elapsed: performance.now() - start, count }));
          if (count === turns + 1) {
            setImmediate(() => {
              longest = Math.max(longest, performance.now() - start);
              turns++;
            });
          }
          Atomics.wait(pause, 0, 0, 30);
        }
        return run(...args);
      };
    }
    return statement;
  };
  try { success(await pending); } finally { db.prepare = prepare; }
  const probe = await ping;
  assert.deepEqual(probe.reply, {});
  assert.equal(count, 20);
  assert.ok(probe.elapsed < 200 && probe.count < 20, JSON.stringify(probe));
  assert.equal(turns, count);
  assert.ok(longest < 200, String(longest));
  console.log('Slow warm-up, longest turn in ms', longest, 'ping in ms', probe.elapsed);
  const heldGap = success(await race('health', {}, () =>
    db.exec("DELETE FROM history_trust WHERE message_id = 'leaf4999'")));
  assert.equal(heldGap.gaps, gaps);
  assert.equal(heldGap.as_of, snapshot());
  assert.equal(success(await call('health')).gaps, gaps - 2);
  db.exec("DELETE FROM attachments WHERE id LIKE 'gap%'; INSERT INTO history_trust VALUES ('leaf4999', 'synthetic', 'released')");
  // Older than the source and date witnesses, each of these paths decides a separate field.
  const grove = path.join('grove', 'pine');
  const twig = path.join(grove, 'twig');
  const stateFile = path.join(root, '.spar', 'websync-state.json');
  fs.writeFileSync(stateFile, '{');
  const piece = (id, n, file) => {
    db.prepare("INSERT INTO conversation_segments VALUES (?, ?, ?, ?, NULL, ?, '2020-01-01', NULL)")
      .run(id, 'fern' + n, 'fern' + n, id, file);
    db.prepare("INSERT INTO messages VALUES (?, ?, ?, 0, 'user', 'Twig', NULL, '2020-01-01', NULL, NULL)").run(id, id, id);
    db.prepare("INSERT INTO history_trust VALUES (?, 'synthetic', 'released')").run(id);
  };
  piece('success', 0, 'tree');
  piece('failure', 0, 'wood');
  piece('capture', 1, 'fir');
  piece('root', 1, twig);
  piece('interval', 2, 'trunk');
  piece('group', 3, 'spar-match');
  piece('web', 4, 'websync.jsonl');
  piece('mask', 5, 'willow');
  piece('move', 6, 'moss');
  for (const [account, file] of [['fern1', 'fir'], ['fern1', twig], ['fern2', 'trunk']]) {
    db.prepare("INSERT INTO capture_state VALUES (?, ?, 1, 'old', '', 1, zeroblob(0), 1)").run(account, file);
  }
  const run = (id, format, file, date = '2021-01-01', status = 'completed') =>
    db.prepare("INSERT INTO import_runs VALUES (?, ?, ?, '', ?, ?, ?, '{}', '[]')").run(id, format, file, date, date, status);
  run('good', 'canonical', 'tree');
  run('bad', 'export:fern0', 'wood', '2022-01-01', 'failed');
  run('directory', 'codex', grove);
  run('dated', 'canonical', 'file2');
  run('sync', 'canonical', 'file4');
  run('hidden', 'canonical', 'file5', '2021-01-01', 'failed');
  run('mask', 'canonical', 'willow', '2022-01-01');
  db.exec("UPDATE import_runs SET finished_at=NULL WHERE id='mask'");
  run('move', 'canonical', 'moss', '2022-01-01', 'failed');
  for (const change of [
    "UPDATE import_runs SET finished_at = '2020-01-01' WHERE id = 'good'",
    "UPDATE import_runs SET status = 'partial' WHERE id = 'bad'",
    "DELETE FROM capture_state WHERE account_id = 'fern2'"
  ]) {
    await refuse('health', () => db.exec(change));
  }
  db.exec("INSERT INTO capture_state VALUES ('fern2', 'trunk', 1, 'old', '', 1, zeroblob(0), 1)");
  await refuse('health', () => db.prepare("DELETE FROM capture_state WHERE path = ?").run(twig));
  db.prepare("INSERT INTO capture_state VALUES ('fern1', ?, 1, 'old', '', 1, zeroblob(0), 1)").run(twig);
  const rows = success(await call('health')).rows;
  const row = (list, n) => list.find(r => r.id === 'fern' + n);
  const hold = async id => (await changed('health', () =>
    db.prepare('DELETE FROM history_trust WHERE message_id = ?').run(id))).rows;
  assert.equal(row(rows, 0).state, 'failed');
  assert.ok(row(rows, 0).last_successful_check);
  assert.equal(row(await hold('success'), 0).last_successful_check, null);
  db.exec("INSERT INTO history_trust VALUES ('success', 'synthetic', 'released')");
  assert.equal(row(await hold('failure'), 0).state, 'ok');
  assert.equal(row(rows, 1).state, 'late');
  assert.equal(row(await hold('root'), 1).last_successful_check, null);
  assert.equal(row(rows, 2).state, 'late');
  assert.equal(row(await hold('interval'), 2).state, 'ok');
  assert.ok(rows.some(r => r.id === 'saved.players'));
  assert.ok(row(await hold('group'), 3));
  assert.equal(row(rows, 4).state, 'unknown');
  assert.equal(row(success(await race('health', {}, () => fs.unlinkSync(stateFile))).rows, 4).state, 'ok');
  assert.equal(row(success(await call('health')).rows, 4).state, 'ok');
  fs.writeFileSync(stateFile, '{');
  assert.equal(row(await hold('web'), 4).state, 'ok');
  assert.equal(row(rows, 5).state, 'unknown');
  assert.equal(row(await hold('mask'), 5).state, 'failed');
  assert.match(success(await call('enterprise_context')).coverage, /Fern 6/);
  const moved = await changed('enterprise_context', () =>
    db.exec("UPDATE conversation_segments SET imported_from='reed' WHERE id='move'"));
  assert.match(moved.coverage, /newest check/);
  assert.doesNotMatch(moved.coverage, /Fern 6/);
  run('arrival', 'canonical', 'new-file', '2022-01-01', 'failed');
  const releaseMove = () => db.exec("INSERT INTO history_trust VALUES ('move', 'synthetic', 'released')");
  releaseMove();
  const earlier = success(await race('health', {}, () => {
    // A direct edit revokes trust. Release the new match before delivery.
    db.exec("UPDATE conversation_segments SET imported_from='new-file' WHERE id='move'");
    releaseMove();
    piece('arrival', 7, 'new-file');
  }));
  // Fern 6 was relinked and released, Fern 7 arrived. Neither was recorded evidence.
  assert.equal(earlier.as_of, snapshot());
  const later = success(await call('health'));
  for (const n of [6, 7]) {
    assert.equal(row(earlier.rows, n).state, 'unknown');
    assert.equal(row(later.rows, n).state, 'failed');
  }
  fs.unlinkSync(stateFile);
  const writeWeb = paused => fs.writeFileSync(stateFile, JSON.stringify({
    accounts: [{ label: 'Fern 4', provider: 'chatgpt', paused, last_run_at: '2024-01-01' }]
  }), { mode: 0o600 });
  writeWeb(true);
  assert.equal(row(success(await call('health')).rows, 4).state, 'paused');
  assert.equal(row(success(await race('health', {}, () => writeWeb(false))).rows, 4).state, 'late');
  assert.match(success(await race('enterprise_context', {}, () => writeWeb(true))).coverage, /paused chatgpt: Fern 4/);
  // A second sync change exhausts the one retry. Neither answer may escape.
  gated();
  const unstable = call('health');
  const first = await ready();
  writeWeb(false);
  release(first);
  const second = await ready();
  settings.execArgv = [];
  writeWeb(true);
  release(second);
  const denied = await unstable;
  assert.equal(denied.isError, true);
  assert.equal(text(denied), require('../../lib/hub/search-process').changed);
  await refuse('health', () => {
    writeWeb(false);
    db.exec("UPDATE provider_accounts SET label = 'Changed' WHERE id = 'fern4'");
  });
});

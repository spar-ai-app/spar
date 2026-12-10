'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { openHub, addAccount, addProject, transaction } = require('../lib/hub/store');
const { brief } = require('../lib/hub/recall');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-recall-bench-'));
const db = openHub(root);
try {
  const account = addAccount(db, 'test', 'Benchmark');
  const project = { id: addProject(db, 'Benchmark'), name: 'Benchmark' };
  const stamp = '2026-12-01T00:00:00Z';
  const task = 'Amber Birch Cedar Dune Elm Flint Grove Hazel Iris Juniper Kelp Larch Maple Nickel Oak Pine';
  const words = task.split(' ');
  db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run('chat', project.id, 'Fixture', stamp, stamp);
  db.prepare('INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, native_title, imported_from, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('segment', 'chat', account, 'chat', null, 'test', stamp);
  const add = db.prepare("INSERT INTO messages (id, segment_id, native_id, position, role, content, model, created_at, raw_json) VALUES (?, 'segment', NULL, ?, 'assistant', ?, NULL, ?, NULL)");
  transaction(db, () => {
    for (let i = 0; i < 100_000; i++) {
      const content = i % 1000 === 0 ? task : words[i % words.length] + ' routine fixture entry';
      add.run(String(i), i, content, stamp);
    }
  });
  const start = performance.now();
  const result = transaction(db, () => brief(db, project, account, task, null, { connector: true }), true);
  const elapsed = performance.now() - start;
  console.log(`100,000 messages, 16 terms, ${result.items.message_ids.length} excerpts: ${elapsed.toFixed(1)} ms`);
  assert.ok(result.items.message_ids.length > 0);
  assert.ok(elapsed < 200, 'Recall coverage exceeded 200 ms.');
} finally {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
}

'use strict';
let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-best-first-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
delete process.env.SPAR_HUB_DIR;
delete process.env.SPAR_PLAYER;

const { openHub, addAccount, addProject, grant } = require('../../lib/hub/store');

let db;
try {
  db = openHub(path.join(home, 'hub'));

  const garden = addProject(db, 'Garden');
  const attic = addProject(db, 'Attic');

  const reader = addAccount(db, 'chatgpt', 'Reader');
  grant(db, reader, garden);
  const writer = addAccount(db, 'claude', 'Writer');

  const chat = (id, projectId, texts, { held = false, date = i => '2026-01-01T00:00:00.000Z' } = {}) => {
    const d = date(0);
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(id, projectId, 'Chat ' + id, d, d);
    db.prepare('INSERT INTO conversation_segments VALUES (?, ?, ?, ?, NULL, NULL, ?, NULL)').run('s-' + id, id, writer, id, d);
    texts.forEach((text, i) => {
      db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, 'user', ?, NULL, ?, NULL, NULL)").run(id + '-' + i, 's-' + id, id + '-' + i, i, text, date(i));
      if (!held) {
        db.prepare("INSERT OR REPLACE INTO history_trust VALUES (?, 'export', 'released')").run(id + '-' + i);
      }
    });
  };

  const dayDate = i => '2026-01-' + String(i % 28 + 1).padStart(2, '0') + 'T00:00:00.000Z';
  chat('denied', attic, Array(60).fill('error test file'));
  chat('mine', garden, Array(50).fill('error test file'), { date: dayDate });
  chat('held', garden, Array(10).fill('error test file'), { held: true });
  chat('long', garden, Array(300).fill('the error in the test file is one of many ' + 'plain words '.repeat(20)));
  chat('other', garden, Array(5).fill('a test of another error'));

  const { searchMessages, settings } = require('../../lib/hub/search');

  const prepare = db.prepare.bind(db);
  let asked = 0;
  db.prepare = sql => {
    const statement = prepare(sql);
    if (/WHERE m\.rowid = CAST\(\? AS INTEGER\)/.test(sql)) {
      const get = statement.get.bind(statement);
      statement.get = (...args) => {
        asked++;
        return get(...args);
      };
    }
    return statement;
  };

  const both = (query, options) => {
    settings.readableLimit = 1e9;
    const oldResult = searchMessages(db, reader, query, options);
    settings.readableLimit = 0;
    const newResult = searchMessages(db, reader, query, options);
    if (options.count) {
      assert.equal(newResult, oldResult);
      return newResult;
    }
    const mapped = result => ({ rows: result.map(({ message_id: id, match, excerpt }) => ({ id, match, excerpt })), more: result.more });
    assert.deepEqual(mapped(newResult), mapped(oldResult));
    return newResult;
  };
  const base = { releasedOnly: true, includeAttachments: false };

  const first = both('error test file', { ...base, limit: 5 });
  both('error test file', { ...base, limit: 5, offset: 48 });
  both('error test file', { ...base, limit: 20, offset: 45 });
  both('error', { ...base, limit: 10 });
  both('test error', { ...base, limit: 10 });
  both('"test file"', { ...base, limit: 7 });
  both('eror test', { ...base, limit: 5 });
  both('error test file', { ...base, limit: 5, project: 'Garden' });
  both('error test file', { ...base, count: true });
  both('error test file', { ...base, limit: 5, offset: -1 });

  asked = 0;
  settings.readableLimit = 0;
  searchMessages(db, reader, 'error test file', { ...base, limit: 5 });
  assert.ok(asked >= 1 && asked <= 120, 'expected between 1 and 120 eligibility checks, got ' + asked);

  const seen = [];
  for (const result of [first]) {
    for (const row of result) seen.push(row.message_id);
  }
  assert.equal(seen.some(id => id.startsWith('denied-') || id.startsWith('held-')), false);

  const other = openHub(path.join(home, 'hub'));
  settings.readableLimit = 0;
  const before = searchMessages(db, reader, 'error test file', { ...base, limit: 5 });
  db.prepare = sql => {
    const statement = prepare(sql);
    if (sql.includes('json_each(?)')) {
      const all = statement.all.bind(statement);
      statement.all = (...args) => {
        other.prepare('DELETE FROM history_trust WHERE message_id = ?').run(before[0].message_id);
        return all(...args);
      };
    }
    return statement;
  };
  const during = searchMessages(db, reader, 'error test file', { ...base, limit: 5 });
  assert.deepEqual(during.map(row => row.message_id), before.map(row => row.message_id));
  assert.equal(during.more, before.more);
  db.prepare = prepare;
  const after = searchMessages(db, reader, 'error test file', { ...base, limit: 5 });
  assert.equal(after.some(row => row.message_id === before[0].message_id), false);
  other.close();
} finally {
  if (db) db.close();
  fs.rmSync(home, { recursive: true, force: true });
}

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
const { brief } = require('../../lib/hub/recall');

let db;
try {
  db = openHub(path.join(home, 'hub'));

  const garden = addProject(db, 'Garden');
  const attic = addProject(db, 'Attic');
  const gardenRow = db.prepare('SELECT * FROM projects WHERE id = ?').get(garden);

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

  chat('denied', attic, Array(40).fill('copper lantern hinge'));
  chat('held', garden, Array(5).fill('copper lantern hinge'), { held: true });
  const tieDate = i => '2026-02-' + String(i % 28 + 1).padStart(2, '0') + 'T00:00:00.000Z';
  chat('tie', garden, Array(30).fill('copper lantern hinge beside the wooden door'), { date: tieDate });
  chat('worse', garden, Array(200).fill('copper lantern hinge ' + 'and many other plain words about nothing in particular '.repeat(6)));
  chat('noise', garden, Array(300).fill('an unrelated sentence about rivers'));

  const prepare = db.prepare.bind(db);
  let asked = 0;
  const all = [];
  db.prepare = sql => {
    all.push(sql);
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
  const exec = db.exec.bind(db);
  db.exec = sql => {
    all.push(sql);
    return exec(sql);
  };

  const expectedTie = Array.from({ length: 30 }, (_, i) => ({ id: 'tie-' + i, created_at: tieDate(i) }))
    .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)))
    .slice(0, 3)
    .map(row => row.id);

  const result = brief(db, gardenRow, reader, 'copper lantern hinge', null, { connector: true, scope: { wide: false } });
  assert.equal(all.some(sql => sql.includes('search_readable')), false, 'brief should not build a readable-messages temp table');
  assert.equal(asked, 35, 'only the held and tied best matches should be eligibility-checked');
  assert.deepEqual(result.items.message_ids, expectedTie, 'best tied messages should come first, newest first');

  const wideResult = brief(db, gardenRow, reader, 'copper lantern hinge', null, { connector: true, scope: { wide: true } });
  assert.deepEqual(wideResult.items.message_ids, expectedTie, 'wide scope should return the same best messages');

  const wideReader = addAccount(db, 'chatgpt', 'Wide reader');
  grant(db, wideReader, garden);
  grant(db, wideReader, attic);
  chat('attic-open', attic, Array(3).fill('copper lantern hinge'), { date: () => '2026-03-01T00:00:00.000Z' });
  const wideIds = brief(db, gardenRow, wideReader, 'copper lantern hinge', null, { connector: true, scope: { wide: true } }).items.message_ids;
  assert.ok(wideIds.some(id => id.startsWith('attic-open') || id.startsWith('denied')), 'wide reader should see attic or denied messages');
  const narrowIds = brief(db, gardenRow, wideReader, 'copper lantern hinge', null, { connector: true, scope: { wide: false } }).items.message_ids;
  assert.equal(narrowIds.some(id => id.startsWith('attic-open') || id.startsWith('denied')), false, 'narrow reader should not see attic or denied messages');

  const cellar = addProject(db, 'Cellar');
  const cellarRow = db.prepare('SELECT * FROM projects WHERE id = ?').get(cellar);
  const cellarReader = addAccount(db, 'chatgpt', 'Cellar reader');
  grant(db, cellarReader, cellar);
  db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run('big', cellar, 'Chat big', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  db.prepare('INSERT INTO conversation_segments VALUES (?, ?, ?, ?, NULL, NULL, ?, NULL)').run('s-big', 'big', writer, 'big', '2026-01-01T00:00:00.000Z');
  db.exec("INSERT INTO messages (rowid, id, segment_id, native_id, position, role, content, model, created_at, raw_json) VALUES (9007199254740992, 'big-0', 's-big', 'big-0', 0, 'user', 'silver kettle whistle', NULL, '2026-01-01T00:00:00.000Z', NULL)");
  db.exec("INSERT INTO messages (rowid, id, segment_id, native_id, position, role, content, model, created_at, raw_json) VALUES (9007199254740993, 'big-1', 's-big', 'big-1', 1, 'user', 'silver kettle whistle', NULL, '2026-01-01T00:00:00.000Z', NULL)");
  db.prepare("INSERT OR REPLACE INTO history_trust VALUES ('big-1', 'export', 'released')").run();
  const bigResult = brief(db, cellarRow, cellarReader, 'silver kettle whistle', null, { connector: true, scope: { wide: false } });
  assert.deepEqual(bigResult.items.message_ids, ['big-1'], 'large row numbers should return only the released message');

  const stranger = addAccount(db, 'chatgpt', 'Stranger');
  let ids = [];
  try {
    ids = brief(db, gardenRow, stranger, 'copper lantern hinge', null, { connector: true, scope: { wide: false } }).items.message_ids;
  } catch (error) {
    assert.match(error.message, /Access denied/, 'an ungranted account should be denied access');
  }
  assert.deepEqual(ids, [], 'an ungranted account should receive no messages');
} finally {
  if (db) db.close();
  fs.rmSync(home, { recursive: true, force: true });
}

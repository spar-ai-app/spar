'use strict';
let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-masked-copy-'));
process.env.HOME = folder;
process.env.USERPROFILE = folder;
delete process.env.SPAR_HUB_DIR;
const redact = require('../../lib/hub/redact');
const store = require('../../lib/hub/store');
const sync = require('../../lib/hub/sync');
const masked = require('../../lib/hub/masked-copy');
const today = redact.redactCredentials;
const next = redact.redactNext;
function using(filter, run) { redact.redactCredentials = filter; try { return run(); } finally { redact.redactCredentials = today; } }
const hubs = [];
const date = '2026-12-04T00:00:00.000Z';
const laterBase = Date.parse('2026-12-05T00:00:00.000Z');
let touchCount = 0;
function later() { return new Date(laterBase + touchCount * 3600000).toISOString(); }
function mask(filter, text) { const record = { content: text }; return filter(record, {}, null).content; }
function runHub(db, keystore, filter) { return using(filter, () => { for (let i = 0; i < 6; i++) sync.syncIfEnabled(db, keystore); }); }
function pair(name) {
  const base = fs.mkdtempSync(path.join(folder, name + '-'));
  const keys = new Map();
  const keystore = { put: ({ device }, key) => keys.set(device, key), get: ({ device }) => keys.get(device), remove: ({ device }) => keys.delete(device) };
  const here = store.openHub(path.join(base, 'here'));
  const there = store.openHub(path.join(base, 'there'));
  hubs.push(here, there);
  const shared = path.join(base, 'shared');
  fs.mkdirSync(shared, { recursive: true });
  sync.init(here, shared, { keystore, recovery: true });
  const device = sync.config(here);
  sync.configure(there, shared, { group: device.group_id, key: keys.get(device.device), keystore });
  function round(filterHere, filterThere) {
    for (let i = 0; i < 3; i++) { runHub(there, keystore, filterThere); runHub(here, keystore, filterHere); }
  }
  return { here, there, round, shared, keys, keystore };
}
function fill(db, text, list) {
  const account = store.addAccount(db, 'codex', 'Owner', date);
  const project = store.addProject(db, 'Orchard', text, date);
  const conversation = crypto.randomUUID();
  const segment = crypto.randomUUID();
  const message = crypto.randomUUID();
  const checkpoint = crypto.randomUUID();
  const memory = crypto.randomUUID();
  db.prepare('INSERT INTO conversations VALUES (?,?,?,?,?)').run(conversation, project, text, date, date);
  db.prepare('INSERT INTO conversation_segments VALUES (?,?,?,?,?,?,?,?)').run(segment, conversation, account, 'session-1', text, 'import', date, null);
  db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?)').run(message, segment, 'm1', 0, 'user', 'Hello', null, date, null, null);
  db.prepare('INSERT INTO checkpoints VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(checkpoint, conversation, project, text, JSON.stringify(list), '[]', '[]', '[]', '[]', '[]', '[]', account, date);
  db.prepare('INSERT INTO memory_entries (id, scope, project_id, conversation_id, kind, status, content, created_at, updated_at, owner_account_id) VALUES (?,?,?,?,?,?,?,?,?,?)').run(memory, 'project', project, conversation, 'fact', 'verified', text, date, date, account);
  return { account, project, conversation };
}
function texts(db) {
  return {
    title: db.prepare('SELECT title FROM conversations LIMIT 1').get().title,
    instructions: db.prepare('SELECT instructions FROM projects LIMIT 1').get().instructions,
    objective: db.prepare('SELECT objective FROM checkpoints LIMIT 1').get().objective,
    note: db.prepare('SELECT content FROM memory_entries LIMIT 1').get().content,
    native: db.prepare('SELECT native_title FROM conversation_segments LIMIT 1').get().native_title,
    completed: JSON.parse(db.prepare('SELECT completed FROM checkpoints LIMIT 1').get().completed)
  };
}
function assertFull(db, text) { const t = texts(db); assert.equal(t.title, text); assert.equal(t.instructions, text); assert.equal(t.objective, text); assert.equal(t.note, text); assert.equal(t.native, text); assert.deepEqual(t.completed, [text]); }
function touch(db) { const when = later(); touchCount++; db.prepare('UPDATE conversations SET updated_at = ?').run(when); db.prepare('UPDATE projects SET updated_at = ?').run(when); db.prepare('UPDATE memory_entries SET updated_at = ?').run(when); db.prepare('UPDATE checkpoints SET facts = ?').run('["new fact"]'); db.prepare("UPDATE conversation_segments SET current_leaf_native_id = 'leaf-1'").run(); return when; }
function arrived(db) {
  assert.equal(db.prepare('SELECT updated_at FROM conversations LIMIT 1').get().updated_at >= '2026-12-05T00:00:00.000Z', true);
  assert.equal(db.prepare('SELECT updated_at FROM projects LIMIT 1').get().updated_at >= '2026-12-05T00:00:00.000Z', true);
  assert.equal(db.prepare('SELECT updated_at FROM memory_entries LIMIT 1').get().updated_at >= '2026-12-05T00:00:00.000Z', true);
  assert.deepEqual(JSON.parse(db.prepare('SELECT facts FROM checkpoints LIMIT 1').get().facts), ['new fact']);
  assert.equal(db.prepare('SELECT current_leaf_native_id FROM conversation_segments LIMIT 1').get().current_leaf_native_id, 'leaf-1');
}
function snapshot(p) {
  return JSON.stringify([
    p.here.prepare('SELECT max(clock) c, count(*) n FROM sync_versions').get(),
    p.here.prepare('SELECT count(*) n FROM sync_outbox').get(),
    p.there.prepare('SELECT max(clock) c, count(*) n FROM sync_versions').get(),
    p.there.prepare('SELECT count(*) n FROM sync_outbox').get()
  ]);
}
function quiet(p, filterHere, filterThere) { const before = snapshot(p); p.round(filterHere, filterThere); assert.equal(snapshot(p), before); }
function setAll(db, text) {
  db.prepare('UPDATE projects SET instructions = ?').run(text);
  db.prepare('UPDATE conversations SET title = ?').run(text);
  db.prepare('UPDATE checkpoints SET objective = ?').run(text);
  db.prepare('UPDATE memory_entries SET content = ?').run(text);
  db.prepare('UPDATE conversation_segments SET native_title = ?').run(text);
}
function setCompleted(db, list) { db.prepare('UPDATE checkpoints SET completed = ?').run(JSON.stringify(list)); }
const less = 'Rule\nAuthorization: Bearer ${token}.${tag}\nend';
const more = 'Rule\nAuthorization: Bearer ${OAUTH2_TOKEN_V2}\nend';
const both = less + '\nAuthorization: Bearer ${OAUTH2_TOKEN_V2}\nlast';
const secret = ['plum', '4471', 'grove', '9925'].join('-');
function checkTexts() {
  assert.notEqual(mask(today, less), less); assert.equal(mask(next, less), less);
  assert.equal(mask(today, more), more); assert.notEqual(mask(next, more), more);
  assert.notEqual(mask(next, mask(today, both)), mask(today, both));
  assert.notEqual(mask(next, mask(today, both)), mask(next, both));
  assert.equal(mask(today, 'key ' + secret + ' end'), 'key ' + secret + ' end');
  assert.equal(mask(next, 'key ' + secret + ' end'), 'key ' + secret + ' end');
}
const cases = [
  ['1 less today then next here', () => {
    checkTexts();
    const p = pair('case1'); fill(p.here, less, [less]); p.round(today, today);
    touch(p.there); p.round(next, today);
    assertFull(p.here, less); arrived(p.here); quiet(p, next, today);
  }],
  ['2 less both next', () => {
    const p = pair('case2'); fill(p.here, less, [less]); p.round(today, today);
    touch(p.there); p.round(next, next);
    assertFull(p.here, less); arrived(p.here); quiet(p, next, next);
  }],
  ['3 more next there', () => {
    const p = pair('case3'); fill(p.here, more, [more]); p.round(today, today);
    touch(p.there); p.round(today, next);
    assertFull(p.here, more); arrived(p.here); quiet(p, today, next);
  }],
  ['4 both', () => {
    const p = pair('case4'); fill(p.here, both, [both]); p.round(today, next);
    touch(p.there); p.round(next, next);
    assertFull(p.here, both); arrived(p.here); quiet(p, next, next);
  }],
  ['5 short wins', () => {
    const p = pair('case5'); fill(p.here, 'one two three four', ['one two three four']); p.round(today, today);
    setAll(p.there, 'one two'); setCompleted(p.there, ['one two']); touch(p.there); p.round(today, today);
    assertFull(p.here, 'one two'); arrived(p.here); quiet(p, today, today);
  }],
  ['6 manual masked wins', () => {
    const p = pair('case6'); fill(p.here, 'Call Rosalind on Monday', ['Call Rosalind on Monday']); p.round(today, today);
    setAll(p.there, 'Call [redacted] on Monday'); setCompleted(p.there, ['Call [redacted] on Monday']); touch(p.there); p.round(today, today);
    assertFull(p.here, 'Call [redacted] on Monday'); arrived(p.here); quiet(p, today, today);
  }],
  ['7 secret masked locally then remote wins', () => {
    const p = pair('case7'); const text = 'key ' + secret + ' end'; fill(p.here, text, [text]); p.round(today, today);
    setAll(p.here, 'key [redacted] end'); setCompleted(p.here, ['key [redacted] end']);
    touch(p.there); touch(p.there); touch(p.there); touch(p.there); p.round(today, today);
    const t = texts(p.here); assert.equal(JSON.stringify(t).includes(secret), false); arrived(p.here); quiet(p, today, today);
  }],
  ['8 completed list keeps fuller item', () => {
    const p = pair('case8'); fill(p.here, less, [less, 'old', 'stay']); p.round(today, today);
    const maskedItem = mask(today, less);
    setCompleted(p.there, ['new', maskedItem, 'stay']); touch(p.there); p.round(next, today);
    assert.deepEqual(texts(p.here).completed, ['new', less, 'stay']); arrived(p.here); quiet(p, next, today);
  }],
  ['8b completed list known limit', () => {
    const p = pair('case8b'); const text = 'key ' + secret + ' end'; fill(p.here, text, [text, 'stay']); p.round(today, today);
    setCompleted(p.here, ['key [redacted] end', 'stay']);
    setCompleted(p.there, [text, 'stay', 'more']); touch(p.there); touch(p.there); touch(p.there); touch(p.there); p.round(today, today);
    assert.deepEqual(texts(p.here).completed, [text, 'stay', 'more'], 'known limit');
  }],
  ['9 no-op rewrite sends nothing', () => {
    const p = pair('case9'); fill(p.here, less, [less]); p.round(today, today);
    const before = JSON.stringify(p.here.prepare('SELECT * FROM history_revision ORDER BY rowid').all());
    p.there.prepare('UPDATE conversations SET title = title || ?').run('');
    p.there.prepare('UPDATE projects SET instructions = instructions || ?').run('');
    p.there.prepare('UPDATE memory_entries SET content = content || ?').run('');
    p.there.prepare('UPDATE checkpoints SET completed = completed || ?').run('');
    p.there.prepare('UPDATE conversation_segments SET native_title = native_title || ?').run('');
    const beforeVersions = p.here.prepare("SELECT entity, identity, clock, device FROM sync_versions WHERE entity IN ('conversations','projects','memory_entries','checkpoints','conversation_segments') ORDER BY entity, identity").all();
    p.round(next, today);
    for (const beforeRow of beforeVersions) {
      const afterRow = p.here.prepare('SELECT entity, identity, clock, device FROM sync_versions WHERE entity = ? AND identity = ?').get(beforeRow.entity, beforeRow.identity);
      const thereRow = p.there.prepare('SELECT entity, identity, clock, device FROM sync_versions WHERE entity = ? AND identity = ?').get(beforeRow.entity, beforeRow.identity);
      assert.ok(afterRow.clock > beforeRow.clock, 'clock increased for ' + beforeRow.entity + '/' + beforeRow.identity);
      assert.deepEqual(afterRow, thereRow);
    }
    assert.equal(JSON.stringify(p.here.prepare('SELECT * FROM history_revision ORDER BY rowid').all()), before);
    assert.equal(p.here.prepare('SELECT count(*) n FROM sync_outbox').get().n, 0);
    assertFull(p.here, less);
  }],
  ['10 rules alone', () => {
    const trues = [
      ['key [redacted] end', 'key ' + secret + ' end'],
      ['[redacted]-[redacted]', 'a-12345678-87654321'],
      ['x[redacted]-[redacted]y', 'xabc-defghijkl-mnopqrst7y'],
      ['a.*[redacted](b', 'a.*' + secret + '(b']
    ];
    const falses = [
      ['Call [redacted]', 'Call Sam'],
      ['Call [redacted]', 'Call Sam tomorrow'],
      ['Call [redacted]', 'Call [redacted] tomorrow'],
      ['[redacted]', 'Trip plan'],
      ['[redacted]', 'Groceries'],
      ['[redacted]', '\u{1F600}\u{1F600}\u{1F600}\u{1F600}'],
      ['key [redacted] end', 'key ' + secret + ' end end'],
      ['ac', 'a[redacted]c'],
      ['no mark', 'no mark'],
      ['[redacted][redacted]', '1234567\u{1F600}1234567']
    ];
    for (const [a, b] of trues) assert.equal(masked.hides(a, b), true);
    for (const [a, b] of falses) assert.equal(masked.hides(a, b), false);
    for (const x of [less, more, both]) {
      assert.equal(mask(today, mask(today, x)), mask(today, x));
      assert.equal(mask(next, mask(next, x)), mask(next, x));
      const known = [mask(today, x), mask(next, x), mask(next, mask(today, x)), mask(today, mask(next, x))];
      assert.ok(known.includes(mask(today, mask(next, mask(today, x)))), 'a third pass gives a known form');
      assert.ok(known.includes(mask(next, mask(today, mask(next, x)))), 'a third pass gives a known form');
    }
    assert.deepEqual(masked.keptTexts('conversations', { title: null }, { title: '[redacted]' }, undefined, () => null), {});
    assert.equal(masked.keptTexts('checkpoints', { completed: JSON.stringify(['key [redacted] end']) }, { completed: JSON.stringify(['key ' + secret + ' end']) }, undefined, () => null).completed, JSON.stringify(['key [redacted] end']));
    assert.equal(masked.keptTexts('checkpoints', { completed: '["key \\u005bredacted] end"]' }, { completed: JSON.stringify(['key ' + secret + ' end']) }, undefined, () => null).completed, '["key \\u005bredacted] end"]');
    for (const incoming of [[less, mask(today, less)], [mask(today, less), less]]) {
      assert.equal(masked.keptTexts('checkpoints', { completed: JSON.stringify([less, less]) }, { completed: JSON.stringify(incoming) }, undefined, () => null).completed, JSON.stringify([less, less]));
    }
    mask(next, less);
    assert.notEqual(mask(today, less), less);
  }]
];
let failures = 0;
try {
  for (const [name, run] of cases) {
    try { run(); } catch (error) { failures++; console.error(name + ': ' + error.message); }
  }
} finally {
  for (const hub of hubs) { try { hub.close(); } catch {} }
  fs.rmSync(folder, { recursive: true, force: true });
}
if (failures) process.exit(1);
console.log('sync-masked-copy: ok');

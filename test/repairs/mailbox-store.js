'use strict';

const assert = require('node:assert/strict');
let sqlite;
try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) {
  console.log('skipped: this Node has no node:sqlite');
  process.exit(0);
}
const { DatabaseSync } = sqlite;
const store = require('../../lib/hub/mailbox-store');
const roles = require('../../lib/hub/mailbox-roles');

const SCOPE = 'S';
const NOW = Date.parse('2025-01-01T00:00:00.000Z');
const KEYS = {
  planner: '1'.repeat(64),
  builder: '2'.repeat(64),
  reviewer: '3'.repeat(64)
};
const WHO = {
  planner: { scope: SCOPE, role: 'planner', key: KEYS.planner },
  builder: { scope: SCOPE, role: 'builder', key: KEYS.builder },
  reviewer: { scope: SCOPE, role: 'reviewer', key: KEYS.reviewer }
};

function refused(fn, code) {
  let caught;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'expected error with code ' + code);
  assert.equal(caught.code, code);
  return caught;
}

function test(name, fn) {
  const db = new DatabaseSync(':memory:');
  try {
    fn(db);
    console.log('ok - ' + name);
  } catch (err) {
    console.log('not ok - ' + name);
    console.log(err);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}

function fresh(db) {
  db.exec('CREATE TABLE migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  roles.addRole(db, { scope: SCOPE, role: 'planner', key: KEYS.planner });
  roles.addRole(db, { scope: SCOPE, role: 'builder', key: KEYS.builder });
  roles.addRole(db, { scope: SCOPE, role: 'reviewer', key: KEYS.reviewer });
}

function msg(change) {
  return Object.assign({
    schema: 'spar.handoff/1',
    scope: SCOPE,
    id: 'id-1',
    from: 'planner',
    to: 'builder',
    type: 'proposal',
    result: 'hello',
    at: '2026-12-25T10:00:00Z'
  }, change || {});
}

function count(db, sql, params) {
  return Number(db.prepare(sql).get(...(params || [])).count);
}

test('1 sequences per recipient', (db) => {
  fresh(db);
  const first = store.publish(db, WHO.planner, msg({ id: 'a' }), NOW);
  const second = store.publish(db, WHO.planner, msg({ id: 'b' }), NOW + 1000);
  const third = store.publish(db, WHO.planner, msg({ id: 'c' }), NOW + 2000);
  const other = store.publish(db, WHO.planner, msg({ id: 'd', to: 'reviewer' }), NOW + 3000);
  assert.equal(first.sequence, 1);
  assert.equal(second.sequence, 2);
  assert.equal(third.sequence, 3);
  assert.equal(other.sequence, 1);
});

test('2 duplicate envelope', (db) => {
  fresh(db);
  const envelope = msg({ id: 'dup' });
  assert.equal(store.publish(db, WHO.planner, envelope, NOW).duplicate, false);
  const again = store.publish(db, WHO.planner, envelope, NOW + 1000);
  assert.equal(again.duplicate, true);
  assert.equal(again.sequence, 1);
  assert.equal(count(db, 'SELECT COUNT(*) AS count FROM mailbox_messages'), 1);
});

test('3 same id different content conflicts', (db) => {
  fresh(db);
  store.publish(db, WHO.planner, msg({ id: 'same', result: 'one' }), NOW);
  refused(() => store.publish(db, WHO.planner, msg({ id: 'same', result: 'two' }), NOW + 1000), 'mailbox_conflict');
  assert.equal(count(db, 'SELECT COUNT(*) AS count FROM mailbox_messages'), 1);
});

test('4 same id from another sender', (db) => {
  fresh(db);
  store.publish(db, WHO.planner, msg({ id: 'shared' }), NOW);
  const other = store.publish(db, WHO.builder, msg({ from: 'builder', to: 'planner', id: 'shared' }), NOW + 1000);
  assert.equal(other.duplicate, false);
  assert.equal(other.sequence, 1);
  assert.equal(count(db, 'SELECT COUNT(*) AS count FROM mailbox_messages'), 2);
});

test('5 mismatched caller and scope have no role', (db) => {
  fresh(db);
  refused(() => store.publish(db, WHO.planner, msg({ from: 'builder' }), NOW), 'mailbox_no_role');
  refused(() => store.publish(db, WHO.planner, msg({ scope: 'other' }), NOW), 'mailbox_no_role');
  refused(() => store.publish(db, { scope: 'other', role: 'planner' }, msg(), NOW), 'mailbox_no_role');
});

test('6 unknown recipient leaves no counter', (db) => {
  fresh(db);
  refused(() => store.publish(db, WHO.planner, msg({ to: 'ghost' }), NOW), 'mailbox_unknown_recipient');
  assert.equal(count(db, 'SELECT COUNT(*) AS count FROM mailbox_counters WHERE scope = ? AND role = ?', [SCOPE, 'ghost']), 0);
});

test('7 sender limit, duplicate during limit, recovery', (db) => {
  fresh(db);
  const first = msg({ id: 'rate-0' });
  for (let i = 0; i < 60; i += 1) {
    store.publish(db, WHO.planner, msg({ id: 'rate-' + i }), NOW + i * 1000);
  }
  refused(() => store.publish(db, WHO.planner, msg({ id: 'rate-60' }), NOW + 59500), 'mailbox_busy_sender');
  assert.equal(store.publish(db, WHO.planner, first, NOW + 59500).duplicate, true);
  assert.equal(store.publish(db, WHO.planner, msg({ id: 'rate-61' }), NOW + 61000).duplicate, false);
});

test('8 list isolation and oldest unacknowledged start', (db) => {
  fresh(db);
  store.publish(db, WHO.planner, msg({ id: 'f1' }), NOW);
  store.publish(db, WHO.planner, msg({ id: 'f2' }), NOW + 1000);
  store.publish(db, WHO.planner, msg({ id: 'p1', to: 'reviewer' }), NOW + 2000);
  const privateList = store.list(db, WHO.reviewer, {});
  assert.deepEqual(privateList.items.map((item) => item.id), ['p1']);
  store.acknowledge(db, WHO.builder, { id: 'f1', from: 'planner', ref: 'ack-1' });
  const builderList = store.list(db, WHO.builder, {});
  assert.deepEqual(builderList.items.map((item) => item.id), ['f2']);
});

test('9 list after, limit, more and next', (db) => {
  fresh(db);
  for (let i = 1; i <= 3; i += 1) {
    store.publish(db, WHO.planner, msg({ id: 'page-' + i }), NOW + i * 1000);
  }
  store.acknowledge(db, WHO.builder, { id: 'page-1', from: 'planner', ref: 'ack-1' });
  const all = store.list(db, WHO.builder, { after: 0 });
  assert.equal(all.items.length, 3);
  assert.equal(all.items[0].acknowledged, true);
  assert.equal(all.items[0].ack_ref, 'ack-1');
  const firstPage = store.list(db, WHO.builder, { after: 0, limit: 2 });
  assert.equal(firstPage.items.length, 2);
  assert.equal(firstPage.more, true);
  assert.equal(firstPage.next, 2);
  const lastPage = store.list(db, WHO.builder, { after: 2, limit: 2 });
  assert.deepEqual(lastPage.items.map((item) => item.id), ['page-3']);
  assert.equal(lastPage.more, false);
  assert.equal(lastPage.next, 3);
});

test('10 invalid list options', (db) => {
  fresh(db);
  refused(() => store.list(db, WHO.builder, { limit: 0 }), 'mailbox_invalid');
  refused(() => store.list(db, WHO.builder, { limit: 51 }), 'mailbox_invalid');
  refused(() => store.list(db, WHO.builder, { limit: 1.5 }), 'mailbox_invalid');
  refused(() => store.list(db, WHO.builder, { after: -1 }), 'mailbox_invalid');
});

test('11 acknowledge duplicate and conflicting ref', (db) => {
  fresh(db);
  store.publish(db, WHO.planner, msg({ id: 'ack-me' }), NOW);
  const first = store.acknowledge(db, WHO.builder, { id: 'ack-me', from: 'planner', ref: 'ref-1' });
  const again = store.acknowledge(db, WHO.builder, { id: 'ack-me', from: 'planner', ref: 'ref-1' });
  assert.deepEqual(again, first);
  assert.equal('duplicate' in again, false);
  assert.equal('duplicate' in first, false);
  assert.equal(again.ack_at, first.ack_at);
  refused(() => store.acknowledge(db, WHO.builder, { id: 'ack-me', from: 'planner', ref: 'ref-2' }), 'mailbox_conflict');
});

test('12 acknowledge wrong recipient looks nonexistent', (db) => {
  fresh(db);
  store.publish(db, WHO.planner, msg({ id: 'secret' }), NOW);
  const wrong = refused(
    () => store.acknowledge(db, WHO.reviewer, { id: 'secret', from: 'planner', ref: 'r' }),
    'mailbox_not_found'
  );
  const missing = refused(
    () => store.acknowledge(db, WHO.builder, { id: 'missing', from: 'planner', ref: 'r' }),
    'mailbox_not_found'
  );
  assert.equal(wrong.message, missing.message);
});

test('13 status counts and waiting order', (db) => {
  fresh(db);
  store.publish(db, WHO.planner, msg({ id: 's1' }), NOW);
  store.publish(db, WHO.planner, msg({ id: 's2' }), NOW + 1000);
  store.publish(db, WHO.planner, msg({ id: 's3' }), NOW + 2000);
  store.acknowledge(db, WHO.builder, { id: 's1', from: 'planner', ref: 'ack-1' });
  const sender = store.status(db, WHO.planner);
  assert.equal(sender.sent.total, 3);
  assert.equal(sender.sent.acknowledged, 1);
  assert.deepEqual(sender.sent.waiting.map((item) => item.id), ['s2', 's3']);
  const recipient = store.status(db, WHO.builder);
  assert.equal(recipient.inbox.last, 3);
  assert.equal(recipient.inbox.pending, 2);
  assert.equal(recipient.inbox.oldest_pending, 2);
  assert.ok(!JSON.stringify(recipient.roles).includes('s1'));
  assert.ok(!JSON.stringify(recipient.roles).includes('s2'));
  assert.ok(!JSON.stringify(recipient.roles).includes('s3'));
});

test('14 mailbox full at 2000 unacknowledged', (db) => {
  fresh(db);
  const accepted = new Date(NOW - 3600000).toISOString();
  for (let i = 1; i <= 2000; i += 1) {
    db.prepare(
      'INSERT INTO mailbox_messages (scope, recipient, sequence, sender, id, hash, accepted_at, body, ack_ref, ack_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)'
    ).run(SCOPE, 'builder', i, 'planner', 'x' + i, 'h' + i, accepted, JSON.stringify(msg({ id: 'x' + i })));
  }
  db.prepare('INSERT INTO mailbox_counters (scope, role, last) VALUES (?, ?, ?)').run(SCOPE, 'builder', 2000);
  refused(() => store.publish(db, WHO.planner, msg({ id: 'over' }), NOW), 'mailbox_full');
  assert.equal(count(db, 'SELECT COUNT(*) AS count FROM mailbox_messages'), 2000);
});

test('15 acknowledged body pruning keeps rows and new message', (db) => {
  fresh(db);
  const base = Date.parse('2024-12-31T00:00:00.000Z');
  for (let i = 1; i <= 2001; i += 1) {
    db.prepare(
      'INSERT INTO mailbox_messages (scope, recipient, sequence, sender, id, hash, accepted_at, body, ack_ref, ack_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      SCOPE, 'builder', i, 'planner', 'old-' + i, 'h' + i,
      new Date(base + i * 1000).toISOString(), JSON.stringify(msg({ id: 'old-' + i })),
      'ref-' + i, new Date(base + i * 1000).toISOString()
    );
  }
  db.prepare('INSERT INTO mailbox_counters (scope, role, last) VALUES (?, ?, ?)').run(SCOPE, 'builder', 2001);
  const published = store.publish(db, WHO.planner, msg({ id: 'brand-new' }), NOW);
  assert.equal(published.sequence, 2002);
  assert.equal(count(db, 'SELECT COUNT(*) AS count FROM mailbox_messages WHERE ack_at IS NOT NULL AND body IS NOT NULL'), 1999);
  assert.equal(count(db, 'SELECT COUNT(*) AS count FROM mailbox_messages'), 2002);
  assert.equal(count(db, 'SELECT COUNT(*) AS count FROM mailbox_messages WHERE id = ?', ['brand-new']), 1);
});

test('16 removeRole pending, force, sequence continues', (db) => {
  fresh(db);
  store.publish(db, WHO.planner, msg({ id: 'pending-1' }), NOW);
  refused(() => roles.removeRole(db, { scope: SCOPE, role: 'builder' }), 'mailbox_pending');
  const removed = roles.removeRole(db, { scope: SCOPE, role: 'builder', force: true });
  assert.equal(removed.dropped, 1);
  assert.equal(typeof removed.dropped, 'number');
  roles.addRole(db, { scope: SCOPE, role: 'builder', key: KEYS.builder });
  assert.equal(store.publish(db, WHO.planner, msg({ id: 'after-remove' }), NOW + 1000).sequence, 2);
});

test('17 addRole conflicts and listRoles hides keys', (db) => {
  fresh(db);
  refused(() => roles.addRole(db, { scope: SCOPE, role: 'planner', key: '4'.repeat(64) }), 'mailbox_conflict');
  refused(() => roles.addRole(db, { scope: SCOPE, role: 'new-role', key: KEYS.planner }), 'mailbox_conflict');
  const listed = JSON.stringify(roles.listRoles(db, SCOPE));
  assert.ok(!/[0-9a-f]{64}/.test(listed));
});

test('19 a caller whose role was taken away can do nothing', (db) => {
  fresh(db);
  store.publish(db, WHO.planner, msg({ id: 'first' }), NOW);
  roles.removeRole(db, { scope: SCOPE, role: 'builder', force: true });
  const newKey = '4'.repeat(64);
  roles.addRole(db, { scope: SCOPE, role: 'builder', key: newKey });
  store.publish(db, WHO.planner, msg({ id: 'second' }), NOW + 1000);
  refused(() => store.list(db, WHO.builder, {}), 'mailbox_no_role');
  refused(() => store.status(db, WHO.builder), 'mailbox_no_role');
  refused(() => store.acknowledge(db, WHO.builder, { id: 'second', from: 'planner', ref: 'x' }), 'mailbox_no_role');
  refused(() => store.publish(db, WHO.builder, msg({ from: 'builder', to: 'planner', id: 'third' }), NOW + 2000), 'mailbox_no_role');
  const listed = store.list(db, { scope: SCOPE, role: 'builder', key: newKey }, {});
  assert.deepEqual(listed.items.map((item) => item.id), ['second']);
});

test('20 kept texts count the waiting ones', (db) => {
  fresh(db);
  const base = Date.parse('2024-12-31T00:00:00.000Z');
  for (let i = 1; i <= 1500; i += 1) {
    db.prepare(
      'INSERT INTO mailbox_messages (scope, recipient, sequence, sender, id, hash, accepted_at, body, ack_ref, ack_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)'
    ).run(SCOPE, 'builder', i, 'planner', 'w' + i, 'h' + i, new Date(base + i * 1000).toISOString(), JSON.stringify(msg({ id: 'w' + i })));
  }
  for (let i = 1501; i <= 3000; i += 1) {
    db.prepare(
      'INSERT INTO mailbox_messages (scope, recipient, sequence, sender, id, hash, accepted_at, body, ack_ref, ack_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(SCOPE, 'builder', i, 'planner', 'a' + i, 'h' + i, new Date(base + i * 1000).toISOString(), JSON.stringify(msg({ id: 'a' + i })), 'ref-' + i, new Date(base + i * 1000).toISOString());
  }
  db.prepare('INSERT INTO mailbox_counters (scope, role, last) VALUES (?, ?, ?)').run(SCOPE, 'builder', 3000);
  store.publish(db, WHO.planner, msg({ id: 'brand-new' }), NOW);
  assert.equal(count(db, 'SELECT COUNT(*) AS count FROM mailbox_messages WHERE body IS NOT NULL'), 2000);
  assert.equal(count(db, 'SELECT COUNT(*) AS count FROM mailbox_messages WHERE ack_at IS NULL AND body IS NOT NULL'), 1501);
});

test('21 status: last acknowledged, more than fifty waiting, one message by id', (db) => {
  fresh(db);
  for (let i = 1; i <= 53; i += 1) {
    store.publish(db, WHO.planner, msg({ id: 'w' + i }), NOW + i * 1100);
  }
  store.acknowledge(db, WHO.builder, { id: 'w2', from: 'planner', ref: 'ack-2' });
  store.acknowledge(db, WHO.builder, { id: 'w53', from: 'planner', ref: 'ack-53' });
  const status = store.status(db, WHO.planner);
  assert.equal(status.roles.find((row) => row.role === 'builder').last_acknowledged, 53);
  assert.equal(status.roles.find((row) => row.role === 'reviewer').last_acknowledged, 0);
  assert.equal(status.sent.waiting.length, 50);
  assert.equal(status.sent.waiting_more, true);
  assert.equal(store.status(db, WHO.planner, { id: 'w53' }).message.acknowledged, true);
  assert.equal(store.status(db, WHO.planner, { id: 'w52' }).message.acknowledged, false);
  refused(() => store.status(db, WHO.reviewer, { id: 'w52' }), 'mailbox_not_found');
});

test('22 the acknowledge reference follows the text rules', (db) => {
  fresh(db);
  store.publish(db, WHO.planner, msg({ id: 'ref-me' }), NOW);
  refused(() => store.acknowledge(db, WHO.builder, { id: 'ref-me', from: 'planner', ref: '\u0007' }), 'mailbox_invalid');
  refused(() => store.acknowledge(db, WHO.builder, { id: 'ref-me', from: 'planner', ref: 'ghp_' + 'A1b2'.repeat(9) }), 'mailbox_invalid');
  const listed = store.list(db, WHO.builder, {});
  assert.equal(listed.items[0].acknowledged, false);
});

test('18 roleOf key handling with same message', (db) => {
  fresh(db);
  assert.equal(roles.roleOf(db, { scope: SCOPE, key: KEYS.planner }), 'planner');
  const unknown = refused(() => roles.roleOf(db, { scope: SCOPE, key: '9'.repeat(64) }), 'mailbox_no_role');
  const short = refused(() => roles.roleOf(db, { scope: SCOPE, key: 'x' }), 'mailbox_no_role');
  const none = refused(() => roles.roleOf(db, { scope: SCOPE }), 'mailbox_no_role');
  assert.equal(short.message, unknown.message);
  assert.equal(none.message, unknown.message);
});

test('23 a fault of the database is not called a missing role', (db) => {
  fresh(db);
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    if (typeof sql === 'string' && sql.includes('FROM mailbox_roles WHERE scope = ? AND key_hash')) {
      throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' });
    }
    return prepare(sql);
  };
  try {
    let caught;
    try {
      store.list(db, WHO.builder, {});
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'expected store.list to throw');
    assert.equal(caught.code, 'ERR_SQLITE_ERROR');
  } finally {
    delete db.prepare;
  }
});

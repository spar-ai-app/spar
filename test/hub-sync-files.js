'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openHub } = require('../lib/hub/store');
const files = require('../lib/hub/sync-files');
const { hash } = require('../lib/hub/sync-data');

module.exports = function testFiles(ok) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-files-'));
  const hubs = [];
  function hub(name, ids) {
    const db = openHub(path.join(root, name));
    hubs.push(db);
    db.exec(`INSERT INTO provider_accounts VALUES ('a','codex','Owner','d');
      INSERT INTO conversations VALUES ('c',NULL,'title','d','d');
      INSERT INTO conversation_segments VALUES ('s','c','a','session',NULL,'import','d',NULL);
      INSERT INTO messages VALUES ('m','s',NULL,1,'user','text',NULL,'d',NULL,NULL),
        ('other','s',NULL,2,'user','text',NULL,'d',NULL,NULL);
      INSERT INTO attachments VALUES ('${name}','m','x','file','missing',NULL,NULL)`);
    for (const id of ids) db.prepare("INSERT INTO import_keys VALUES ('attachment',?,?)").run(id, name);
    return db;
  }
  function entry(db) {
    files.status(db);
    const rows = db.prepare('SELECT * FROM file_slots').all();
    assert.equal(rows.length, 1);
    return { ...rows[0], ids: files.sources(db, rows[0].local_id) };
  }
  try {
    const parent = hash(JSON.stringify(['message', 'codex', 'Owner', 'session', null, 1]));
    const key = id => hash(JSON.stringify(['attachment', parent, id]));
    const winner = [key('s1'), key('s2')].sort()[0];
    for (const reverse of [false, true]) {
      const mac = hub('mac' + reverse, ['s2', 's1']);
      const pc = hub('pc' + reverse, ['s2']);
      const a = entry(mac), b = entry(pc);
      assert.equal(a.A, key('s1'));
      assert.equal(b.A, key('s2'));
      const pair = [[mac, b], [pc, a]];
      for (const [db, remote] of reverse ? pair.reverse() : pair) {
        assert.equal(files.adopt(db, 'other', remote), null);
        assert.equal(files.adopt(db, 'm', remote).A, winner);
        assert.equal(files.adopt(db, 'm', remote).A, winner);
        assert.deepEqual(entry(db).ids, ['s1', 's2']);
        db.exec("INSERT INTO import_keys SELECT 'attachment','a0',id FROM attachments");
        assert.equal(entry(db).A, winner);
        assert.equal(db.prepare('SELECT count(*) n FROM attachments').get().n, 1);
      }
    }
    ok('same import twice in either order adopts any shared source and pins the smaller slot');

    const input = path.join(root, 'import.jsonl');
    function load(db, id, payload) {
      const records = [
        { type: 'account', id: 'provider', provider: 'claude', label: 'Author' },
        { type: 'conversation', id: 'chat', title: 'Title' },
        { type: 'segment', id: 'segment', conversation_id: 'chat', provider_account_id: 'provider', native_id: 'native' },
        { type: 'message', id: 'message', segment_id: 'segment', position: 0, native_id: 'msg', role: 'user', content: 'text' },
        { type: 'attachment', id, message_id: 'message', name: 'same', content_base64: payload }
      ];
      fs.writeFileSync(input, records.map(row => JSON.stringify(row)).join('\n'));
      const result = require('../lib/hub/import').importCanonical(db, input);
      assert.equal(result.status, 'completed', JSON.stringify(result.problems));
      return result.counts;
    }
    const left = openHub(path.join(root, 'left')), right = openHub(path.join(root, 'right'));
    hubs.push(left, right);
    for (const side of [left, right]) assert.equal(load(side, 's2').attachment, 1);
    left.exec("INSERT INTO import_keys SELECT 'attachment','s1',id FROM attachments");
    const copy = entry(left);
    assert.notEqual(copy.local_id, entry(right).local_id);
    const message = right.prepare('SELECT message_id FROM attachments').get().message_id;
    assert.ok(files.adopt(right, message, copy));
    assert.equal(load(right, 's1', 'YWJj').attachments_filled, 1);
    assert.equal(load(right, 's2', 'YWJj').attachments_filled, 0);
    assert.equal(entry(right).size, 3);
    assert.equal(right.prepare('SELECT count(*) n FROM attachments').get().n, 1);
    ok('independent canonical imports retain one working fill target after adoption');

    const db = hub('local', ['first']);
    const change = () => db.prepare("SELECT * FROM file_changes WHERE local_id = 'local'").get();
    assert.equal(change().generation, 1);
    assert.equal(files.status(db).pending, 1);
    db.exec(`UPDATE attachments SET status='present',content=X'010203';
      INSERT INTO attachments VALUES ('second','m','x','file','present',NULL,X'010203'),
        ('unknown','m','x','file','missing',NULL,NULL);
      INSERT INTO import_keys VALUES ('attachment','second','second');
      INSERT INTO local_only_messages VALUES ('other');
      INSERT INTO attachments VALUES ('private','other','x','file','present',NULL,X'01')`);
    assert.equal(change().generation, 2);
    assert.equal(files.withoutProvenance(db), 1);
    assert.deepEqual(files.status(db), { enabled: false, present_files: 2, present_bytes: 6,
      pending: 0, without_provenance: 1, conflicts: 0 });
    assert.equal(db.prepare('SELECT count(*) n FROM file_slots').get().n, 2);
    assert.equal(files.adopt(db, 'm', { parent, ids: ['first', 'second'], A: key('first') }), null);
    db.exec("DELETE FROM attachments WHERE id='local'");
    assert.equal(change().deleted, 1);
    assert.equal(change().parent, parent);
    assert.equal(change().A, key('first'));
    assert.equal(change().generation, 3);
    assert.equal(db.prepare("SELECT count(*) n FROM file_slots WHERE local_id = 'local'").get().n, 0);
    assert.equal(files.status(db).present_bytes, 3);
    const otherAccount = openHub(path.join(root, 'other-account'));
    hubs.push(otherAccount);
    otherAccount.exec(`INSERT INTO provider_accounts VALUES ('a2','codex','Other','d');
      INSERT INTO conversations VALUES ('c2',NULL,'title','d','d');
      INSERT INTO conversation_segments VALUES ('s2','c2','a2','session',NULL,'import','d',NULL);
      INSERT INTO messages VALUES ('m2','s2',NULL,1,'user','text',NULL,'d',NULL,NULL);
      INSERT INTO attachments VALUES ('att2','m2','x','file','present',NULL,X'010203');
      INSERT INTO import_keys VALUES ('attachment','second','att2')`);
    const secondSlot = db.prepare("SELECT * FROM file_slots WHERE local_id = 'second'").get();
    const otherSlot = entry(otherAccount);
    assert.notEqual(otherSlot.A, secondSlot.A);
    assert.equal(files.adopt(otherAccount, 'm2', { ...secondSlot, ids: ['second'] }), null);
    ok('capture tracks insert, fill and delete, counts distinct slots across accounts and excludes private files');

    const copies = hub('chunks', ['chunks']);
    copies.exec(`UPDATE attachments SET status='present';
      INSERT INTO attachments VALUES ('blob','m','x','spar-file','present',NULL,NULL),
        ('metadata','m','x','spar-file','present','{}',NULL);
      INSERT INTO import_keys VALUES ('attachment','blob','blob'), ('attachment','metadata','metadata');
      UPDATE conversation_segments SET imported_from='spar-match';
      UPDATE messages SET native_id='artifact:old' WHERE id='other';
      INSERT INTO attachments VALUES ('legacy','other','x','file','present',NULL,X'01')`);
    require('../lib/hub/import-payload').saveChunks(copies, 'chunks', [Buffer.from('abc'), Buffer.from('de')]);
    copies.prepare("UPDATE attachments SET note=? WHERE id='blob'").run(JSON.stringify({ sha256: hash('abc'), size: 3 }));
    require('../lib/hub/artifacts').saveBlob(copies, 'm', hash('abc'), Buffer.from('abc'));
    assert.deepEqual(files.status(copies), { enabled: false, present_files: 2, present_bytes: 8,
      pending: 1, without_provenance: 0, conflicts: 0 });
    assert.equal(files.withoutProvenance(copies), 0);
    ok('status counts chunks and retained copies once, excluding legacy match files');

    const hidden = hub('hidden', ['hidden']);
    assert.equal(files.status(hidden).pending, 1);
    assert.equal(hidden.prepare('SELECT count(*) n FROM file_slots').get().n, 1);
    hidden.exec("INSERT INTO local_only_messages VALUES ('m')");
    assert.equal(files.status(hidden).pending, 0);
    assert.equal(hidden.prepare('SELECT count(*) n FROM file_slots').get().n, 0);
    const received = hub('received', ['received']);
    assert.equal(files.status(received).pending, 1);
    assert.equal(received.prepare('SELECT count(*) n FROM file_slots').get().n, 1);
    received.exec(`INSERT INTO sync_config(singleton,enabled,device,folder,group_id,applying)
      VALUES(1,1,'device','folder','group1',1);
      DELETE FROM attachments`);
    assert.equal(files.status(received).pending, 0);
    assert.equal(received.prepare('SELECT count(*) n FROM file_changes').get().n, 0);
    assert.equal(received.prepare('SELECT count(*) n FROM file_slots').get().n, 0);
    ok('late local-only markers and applied history deletes clear slots and pending files');

    const legacy = hub('legacy', []);
    require('./hub-migrations').dropFiles(legacy);
    hubs.pop().close();
    const dir = path.join(root, 'legacy');
    const count = require('node:child_process').spawnSync(process.execPath, [require.resolve('../lib/hub/sync-files')], {
      env: { ...process.env, SPAR_HUB_DIR: dir }, encoding: 'utf8'
    });
    assert.equal(count.status, 0, count.stderr);
    assert.equal(count.stdout.trim(), '1');
    const check = require('../lib/hub/store').openHubReadOnly(dir);
    try {
      assert.equal(check.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name LIKE 'file_%'").get().n, 0);
    } finally { check.close(); }
    ok('standalone count reads a pre-index hub without installing file tables');

    received.exec(`INSERT INTO attachments VALUES ('remote','m','x','file','missing',NULL,NULL)`);
    assert.equal(files.status(received).without_provenance, files.withoutProvenance(received));
    received.exec(`INSERT INTO import_keys VALUES ('attachment','remote','remote')`);
    assert.equal(files.status(received).pending, 1);
    received.exec(`UPDATE attachments SET status='present',content=X'01' WHERE id='remote'`);
    assert.equal(files.status(received).present_files, 1);
    assert.equal(received.prepare('SELECT generation FROM file_changes').get().generation, 0);
    assert.equal(files.adopt(received, 'm', { parent, ids: ['remote'], A: key('remote') }).local_id, 'remote');
    ok('applied writes update file status and allow adoption without advancing generation');

    const deferred = hub('deferred', ['first']);
    const pinned = entry(deferred);
    deferred.exec(`BEGIN; PRAGMA defer_foreign_keys = ON;
      DELETE FROM messages WHERE id='m';
      DELETE FROM attachments WHERE message_id='m';
      COMMIT`);
    const tombstone = deferred.prepare('SELECT * FROM file_changes').get();
    assert.equal(tombstone.deleted, 1);
    assert.equal(tombstone.parent, pinned.parent);
    assert.equal(tombstone.A, pinned.A);
    assert.equal(files.status(deferred).pending, 0);
    assert.equal(deferred.prepare('SELECT count(*) n FROM file_slots').get().n, 0);
    ok('parent-first deletion retains the indexed identity and releases the slot');

    const { deleteConversation } = require('../lib/hub/owner');
    const reimportDir = path.join(root, 'reimport');
    const reimport = openHub(reimportDir);
    hubs.push(reimport);
    assert.equal(load(reimport, 's2', 'YWJj').attachment, 1);
    assert.equal(files.status(reimport).present_files, 1);
    const firstSlot = reimport.prepare('SELECT A, parent FROM file_slots').get();
    deleteConversation(reimport, reimport.prepare('SELECT id FROM conversations').get().id);
    assert.equal(reimport.prepare('SELECT count(*) n FROM file_slots').get().n, 0);
    const deletedIndexed = reimport.prepare('SELECT deleted, A, parent FROM file_changes').get();
    assert.equal(deletedIndexed.deleted, 1);
    assert.equal(deletedIndexed.A, firstSlot.A);
    assert.equal(deletedIndexed.parent, firstSlot.parent);
    assert.equal(load(reimport, 's2', 'YWJj').attachment, 1);
    assert.deepEqual(files.status(reimport), { enabled: false, present_files: 1, present_bytes: 3,
      pending: 0, without_provenance: 0, conflicts: 0 });
    const unindexed = openHub(path.join(root, 'unindexed'));
    hubs.push(unindexed);
    assert.equal(load(unindexed, 's2', 'YWJj').attachment, 1);
    unindexed.exec("INSERT INTO import_keys SELECT 'attachment','s1',id FROM attachments");
    const expectedParent = require('../lib/hub/sync-data').outgoingIdentities(unindexed, new Map())(
      'messages', unindexed.prepare('SELECT id FROM messages').get().id);
    deleteConversation(unindexed, unindexed.prepare('SELECT id FROM conversations').get().id);
    const deletedUnindexed = unindexed.prepare('SELECT deleted, A, parent FROM file_changes').get();
    assert.equal(deletedUnindexed.deleted, 1);
    assert.equal(deletedUnindexed.parent, expectedParent);
    assert.equal(deletedUnindexed.A, hash(JSON.stringify(['attachment', expectedParent, 's1'])));
    const lines = [];
    const priorHubDir = process.env.SPAR_HUB_DIR;
    process.env.SPAR_HUB_DIR = reimportDir;
    try {
      assert.equal(require('../lib/hub/cli').runHub(['hub', 'sync', 'status'], line => lines.push(line)), 0);
    } finally {
      if (priorHubDir === undefined) delete process.env.SPAR_HUB_DIR;
      else process.env.SPAR_HUB_DIR = priorHubDir;
    }
    assert.deepEqual(JSON.parse(lines.at(-1)).files, { enabled: false, present_files: 1, present_bytes: 3,
      pending: 0, without_provenance: 0, conflicts: 0 });
    ok('owner conversation delete preserves slot A, frees slots for reimport, and CLI sync status reports totals');

    const old = hub('old', ['old-key']);
    require('./hub-migrations').dropFiles(old);
    old.exec(`
      INSERT INTO sync_config(singleton,enabled,device,folder,group_id) VALUES(1,1,'device','folder','group1');
      UPDATE attachments SET status='present',content=zeroblob(0)`);
    hubs.pop().close();
    for (let i = 0; i < 2; i++) {
      const reopened = openHub(path.join(root, 'old'));
      try {
        assert.equal(entry(reopened).size, 0);
        assert.equal(files.status(reopened).present_files, 1);
        assert.equal(reopened.prepare('SELECT group_id FROM sync_config').get().group_id, 'group1');
        assert.equal(reopened.prepare('SELECT length(content) n FROM attachments').get().n, 0);
      } finally { reopened.close(); }
    }
    ok('existing paired hub upgrades twice with unchanged keys and empty BLOB');
  } finally {
    for (const db of hubs) db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
};

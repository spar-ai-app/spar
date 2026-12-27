'use strict';
let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }

// Another computer renames a chat that is released on arrival here. Its messages stay held from then on.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-standing-sync-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
const { openHub, transaction, addAccount } = require('../../lib/hub/store');
const sync = require('../../lib/hub/sync');
const standing = require('../../lib/hub/standing');

const date = '2020-01-01T00:00:00.000Z';
const keys = new Map();
const keystore = { put: ({ device }, key) => keys.set(device, key), get: ({ device }) => keys.get(device) };
const shared = path.join(home, 'shared');
fs.mkdirSync(shared);
const [a, b] = ['a', 'b'].map(name => openHub(path.join(home, name)));

const released = (db, id) => db.prepare("SELECT 1 FROM history_trust WHERE message_id = ? AND trust = 'released'").get(id) !== undefined;

(async () => {
  try {
    sync.init(a, shared, { keystore });
    sync.syncIfEnabled(a, keystore);
    sync.configure(b, shared, { group: sync.config(a).group_id, key: keys.get(sync.config(a).device), keystore });
    sync.syncIfEnabled(b, keystore);
    sync.syncIfEnabled(a, keystore);

    const account = addAccount(b, 'claude', 'Owner', date);
    const conversation = randomUUID();
    const segmentId = randomUUID();
    transaction(b, () => {
      b.prepare('INSERT INTO conversations VALUES (?, NULL, ?, ?, ?)').run(conversation, 'Session', date, date);
      b.prepare('INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, created_at, imported_from) VALUES (?, ?, ?, ?, ?, ?)').run(segmentId, conversation, account, 'shared-session', date, 'claude-code-capture');
    });
    sync.syncIfEnabled(b, keystore);
    sync.syncIfEnabled(a, keystore);

    const segmentOnA = a.prepare("SELECT id FROM conversation_segments WHERE native_id = 'shared-session'").get().id;
    const segmentOnB = b.prepare("SELECT id FROM conversation_segments WHERE native_id = 'shared-session'").get().id;
    assert.ok(segmentOnA);
    const conversationOnA = a.prepare('SELECT conversation_id AS id FROM conversation_segments WHERE id = ?').get(segmentOnA).id;

    standing.set(b, 'claude-code-capture', true);
    transaction(b, () => {
      b.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL)').run(randomUUID(), segmentOnB, 'mine', 0, 'user', 'Mine', date);
    });
    const mineOnB = b.prepare("SELECT id FROM messages WHERE native_id = 'mine'").get().id;
    assert.equal(released(b, mineOnB), true);

    standing.set(a, 'claude-code-capture', true);
    sync.syncIfEnabled(b, keystore);
    sync.syncIfEnabled(a, keystore);
    const mineOnA = a.prepare("SELECT id FROM messages WHERE native_id = 'mine'").get().id;
    assert.equal(released(a, mineOnA), false);

    transaction(a, () => {
      a.prepare("UPDATE conversations SET title = 'Renamed there', updated_at = '2020-01-02T00:00:00.000Z' WHERE id = ?").run(conversationOnA);
    });
    sync.syncIfEnabled(a, keystore);
    sync.syncIfEnabled(b, keystore);
    assert.equal(b.prepare('SELECT title FROM conversations WHERE id = ?').get(conversation).title, 'Renamed there');
    assert.equal(released(b, mineOnB), false);

    b.close();
    const reopenedB = openHub(path.join(home, 'b'));
    assert.equal(released(reopenedB, mineOnB), false);
    transaction(reopenedB, () => {
      reopenedB.prepare("UPDATE messages SET content = 'Edited' WHERE id = ?").run(mineOnB);
    });
    assert.equal(released(reopenedB, mineOnB), false);
    reopenedB.close();
  } finally {
    try { a.close(); } catch {}
    try { b.close(); } catch {}
    fs.rmSync(home, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

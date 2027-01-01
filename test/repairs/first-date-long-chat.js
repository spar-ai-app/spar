'use strict';
let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'first-date-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const chatDate = '2025-01-01T00:00:00.000Z';
const baseTime = Date.UTC(2025, 1, 1, 0, 0, 0);

function messageDate(offsetSeconds) {
  return new Date(baseTime + offsetSeconds * 1000).toISOString();
}

let db;
try {
  const { openHub, addAccount, transaction } = require('../../lib/hub/store');
  const standing = require('../../lib/hub/standing');
  const quarantine = require('../../lib/hub/quarantine');
  db = openHub(path.join(home, 'hub'));
  standing.install(db);
  quarantine.install(db);

  const account = addAccount(db, 'claude', 'Mine');
  const insertConversation = db.prepare('INSERT INTO conversations VALUES (?, NULL, ?, ?, ?)');
  const insertSegment = db.prepare('INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, created_at, imported_from) VALUES (?, ?, ?, ?, ?, ?)');
  const insertMessage = db.prepare(`INSERT INTO messages VALUES (?, ?, ?, ?, 'user', ?, NULL, ?, NULL, NULL)`);
  const releaseMessage = db.prepare(`INSERT INTO history_trust (message_id, source, trust) VALUES (?, 'test', 'released')`);

  function addConversation(id) {
    insertConversation.run(id, id, chatDate, chatDate);
  }

  function addSegment(conversationId, segmentId, segmentDate) {
    insertSegment.run(segmentId, conversationId, account, 'native-' + segmentId, segmentDate, 'claude-code-capture');
  }

  function addLongChat(chatId, segmentId, count) {
    addConversation(chatId);
    addSegment(chatId, segmentId, chatDate);
    transaction(db, () => {
      for (let position = 0; position < count; position++) {
        insertMessage.run(`${chatId}-msg-${position}`, segmentId, `${chatId}-msg-${position}`, position, 'message ' + position, messageDate(position));
      }
    });
    transaction(db, () => {
      for (let position = 1; position < count; position += 2) {
        releaseMessage.run(`${chatId}-msg-${position}`);
      }
    });
  }

  addLongChat('conv-long', 'seg-long', 6000);
  addLongChat('conv-small', 'seg-small', 1500);

  const condition = quarantine.readerMessage(false, false);
  function dates(id) {
    return quarantine.readerDates(db, id, condition);
  }

  const longDates = dates('conv-long');
  assert.equal(longDates.created_at, messageDate(1));
  assert.equal(longDates.updated_at, messageDate(5999));

  function fastestTime(id) {
    let best = Infinity;
    for (let run = 0; run < 3; run++) {
      const started = performance.now();
      dates(id);
      const elapsed = performance.now() - started;
      if (elapsed < best) best = elapsed;
    }
    return best;
  }

  const smallTime = fastestTime('conv-small');
  const longTime = fastestTime('conv-long');
  assert.ok(longTime < 9 * smallTime + 60, `long chat took ${longTime} ms, small chat took ${smallTime} ms`);

  releaseMessage.run('conv-long-msg-0');
  assert.equal(dates('conv-long').created_at, chatDate);
  assert.equal(dates('conv-long').updated_at, messageDate(5999));

  addConversation('conv-empty');
  addSegment('conv-empty', 'seg-empty', chatDate);
  transaction(db, () => {
    for (let position = 0; position < 3; position++) {
      insertMessage.run(`conv-empty-msg-${position}`, 'seg-empty', `conv-empty-msg-${position}`, position, 'message ' + position, messageDate(position));
    }
  });
  assert.equal(dates('conv-empty').created_at, chatDate);

  addConversation('conv-two');
  addSegment('conv-two', 'seg-two-late', '2025-02-10T00:00:00.000Z');
  addSegment('conv-two', 'seg-two-early', '2025-02-05T00:00:00.000Z');
  const twoEntries = [
    ['msg-two-late-0', 'seg-two-late', 0, '2025-02-01T00:00:00.000Z'],
    ['msg-two-late-1', 'seg-two-late', 1, '2025-02-01T00:00:01.000Z'],
    ['msg-two-early-0', 'seg-two-early', 0, '2025-03-01T00:00:00.000Z'],
    ['msg-two-early-1', 'seg-two-early', 1, '2025-03-01T00:00:01.000Z']
  ];
  transaction(db, () => {
    for (const [id, segmentId, position, createdAt] of twoEntries) {
      insertMessage.run(id, segmentId, id, position, 'message ' + position, createdAt);
    }
  });
  transaction(db, () => {
    releaseMessage.run('msg-two-early-1');
    releaseMessage.run('msg-two-late-0');
    releaseMessage.run('msg-two-late-1');
  });
  assert.equal(dates('conv-two').created_at, '2025-03-01T00:00:01.000Z');
} finally {
  if (db) db.close();
  fs.rmSync(home, { recursive: true, force: true });
}

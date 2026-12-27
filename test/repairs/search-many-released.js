'use strict';
let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'search-many-released-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

try {
  const { openHub, addAccount, addProject, grant } = require('../../lib/hub/store');
  const search = require('../../lib/hub/search');
  const { searchMessages, settings } = search;

  const db = openHub(path.join(home, 'hub'));
  const account = addAccount(db, 'claude', 'Reader');
  const orchardId = addProject(db, 'Orchard');
  const lockedId = addProject(db, 'Locked');
  grant(db, account, orchardId);

  const date = '2026-01-01T00:00:00.000Z';
  function addConversation(id, projectId, title) {
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(id, projectId, title, date, date);
    db.prepare('INSERT INTO conversation_segments VALUES (?, ?, ?, ?, NULL, NULL, ?, NULL)').run(id + '-segment', id, account, id + '-native', date);
    return id + '-segment';
  }

  const orchardSegment = addConversation('orchard-conv', orchardId, 'Orchard');
  const lockedSegment = addConversation('locked-conv', lockedId, 'Locked');

  const orchardIds = [];
  for (let i = 1; i <= 4; i++) {
    const id = 'orchard-message-' + i;
    orchardIds.push(id);
    db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, 'user', 'blue lantern', NULL, ?, NULL, NULL)").run(id, orchardSegment, id + '-native', i, date);
  }
  const lockedIds = [];
  for (let i = 1; i <= 2; i++) {
    const id = 'locked-message-' + i;
    lockedIds.push(id);
    db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, 'user', 'blue lantern', NULL, ?, NULL, NULL)").run(id, lockedSegment, id + '-native', i, date);
  }

  for (const id of orchardIds.slice(0, 3)) {
    db.prepare("INSERT INTO history_trust VALUES (?, 'export', 'released')").run(id);
  }
  for (const id of lockedIds) {
    db.prepare("INSERT INTO history_trust VALUES (?, 'export', 'released')").run(id);
  }

  const executed = [];
  const originalExec = db.exec.bind(db);
  db.exec = (sql) => {
    executed.push(sql);
    return originalExec(sql);
  };

  const originalLimit = settings.readableLimit;
  let first;
  let second;
  try {
    settings.readableLimit = 5;
    executed.length = 0;
    first = searchMessages(db, account, 'blue lantern', { releasedOnly: true, includeAttachments: false, limit: 10 });
    const firstUsedReadable = executed.some((sql) => String(sql).includes('search_readable'));

    settings.readableLimit = 4;
    executed.length = 0;
    second = searchMessages(db, account, 'blue lantern', { releasedOnly: true, includeAttachments: false, limit: 10 });
    const secondUsedReadable = executed.some((sql) => String(sql).includes('search_readable'));

    assert.deepEqual(first.map((row) => row.message_id), second.map((row) => row.message_id));
    assert.deepEqual(first.map((row) => row.message_id), orchardIds.slice(0, 3));
    assert.equal(firstUsedReadable, true);
    assert.equal(secondUsedReadable, false);
  } finally {
    settings.readableLimit = originalLimit;
  }

  db.close();
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}

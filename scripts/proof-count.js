'use strict';

// Counts the matches of a hub COPY that are proven to have run here, and why the others are not.
// rebuilt counts the matches that players and apps see rebuilt from their messages.
// hidden_chats counts the saved app chats that the upgrade hid and the owner has not released.
// Opening a hub upgrades it and removes old proofs, so this refuses the real hub folder. It prints counts only.
// Usage: node scripts/proof-count.js <folder that holds a copy of spar.db>
const path = require('node:path');
const { openHub, isDefaultHubDir } = require('../lib/hub/store');
const q = require('../lib/hub/quarantine');

const dir = process.argv[2] && path.resolve(process.argv[2]);
if (!dir || isDefaultHubDir(dir)) {
  console.error('Usage: node scripts/proof-count.js <folder that holds a copy of spar.db, never the real hub folder>');
  process.exit(2);
}
const db = openHub(dir, { recover: false });
try {
  const check = q.earlierCheck(db);
  const report = { matches: 0, proven: 0, rebuilt: 0, unproven: {} };
  for (const { id, raw_json } of db.prepare('SELECT id, raw_json FROM matches').all()) {
    report.matches++;
    const proven = q.ranHere(db, id);
    // Players see a match once part of it is released. Only a proven and fully released one is shown as saved.
    if (q.titleVisible(db, id) && !(proven && q.marker(db, id).trust === 'released')) report.rebuilt++;
    if (proven) { report.proven++; continue; }
    const reason = check(id, raw_json) ?? 'passes the upgrade checks but has no matching proof';
    report.unproven[reason] = (report.unproven[reason] ?? 0) + 1;
  }
  report.hidden_chats = q.hiddenChats(db).length;
  console.log(JSON.stringify(report, null, 2));
} finally { db.close(); }
